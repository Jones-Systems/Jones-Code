import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DelegatedFrom } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

// A delegated task whose child runs in a linked environment is recorded on
// its parent without a child thread here, and completing it wakes the parent
// the way a local child's result does.

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for delegated task records"),
} as ProviderAdapter.ProviderAdapter["Service"];

/** Every parent wake the orchestrator offers, for the tests to read. */
class Offers extends Context.Service<
  Offers,
  Ref.Ref<ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>>
>()("t3/orchestration-v2/RemoteDelegatedTask.test/Offers") {}
const layerOffers = Layer.effect(
  Offers,
  Ref.make<ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>>([]),
);
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "remote-delegated-task" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      continuationRequests: Layer.effect(
        ProviderContinuationRequests.ProviderContinuationRequests,
        Offers.pipe(
          Effect.map((offers) => ({
            offer: (request: ProviderContinuationRequests.ProviderContinuationRequest) =>
              Ref.update(offers, (seen) => [...seen, request]),
            take: Effect.never,
          })),
        ),
      ).pipe(Layer.provide(layerOffers)),
    },
  ),
  // The same memoized offers the queue above records into.
  layerOffers,
);

const seedLiveThread = (name: string, delegatedFrom?: OrchestrationV2DelegatedFrom) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(`thread:${name}`);
    const runId = RunId.make(`run:${name}`);
    const rootNodeId = NodeId.make(`node:${name}:root`);
    const providerThreadId = ProviderThreadId.make(`provider-thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: delegatedFrom ? "agent" : "user",
      creationSource: delegatedFrom ? "mcp" : "web",
      ...(delegatedFrom && { linkOrigin: { sessionId: "link", label: "Laptop" }, delegatedFrom }),
      commandId: CommandId.make(`command:create:${name}`),
      threadId,
      projectId: ProjectId.make("project:remote-delegated-task"),
      title: delegatedFrom ? "Worker" : "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* sink.write({
      commandId: CommandId.make(`command:seed:${name}`),
      events: [
        {
          id: EventId.make(`event:seed-provider-thread:${name}`),
          type: "provider-thread.updated",
          threadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: rootNodeId,
            nativeThreadRef: { driver, nativeId: `native:${name}`, strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`event:seed-node:${name}`),
          type: "node.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: rootNodeId,
            threadId,
            runId,
            parentNodeId: null,
            rootNodeId,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make(`event:seed-run:${name}`),
          type: "run.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`message:seed-user:${name}`),
            rootNodeId,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    return { threadId, runId, rootNodeId };
  });

const remoteChild = {
  environmentId: EnvironmentId.make("environment:box"),
  threadId: ThreadId.make("thread:on-the-box"),
  label: "Box",
};

/** A parent thread whose run is live, as when its agent calls delegate_task. */
const seedLiveParent = (name: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(`thread:${name}`);
    const runId = RunId.make(`run:${name}`);
    const rootNodeId = NodeId.make(`node:${name}:root`);
    const providerThreadId = ProviderThreadId.make(`provider-thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:create:${name}`),
      threadId,
      projectId: ProjectId.make("project:remote-delegated-task"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* sink.write({
      commandId: CommandId.make(`command:seed:${name}`),
      events: [
        {
          id: EventId.make(`event:seed-provider-thread:${name}`),
          type: "provider-thread.updated",
          threadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: rootNodeId,
            nativeThreadRef: { driver, nativeId: `native:${name}`, strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`event:seed-node:${name}`),
          type: "node.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: rootNodeId,
            threadId,
            runId,
            parentNodeId: null,
            rootNodeId,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make(`event:seed-run:${name}`),
          type: "run.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`message:seed-user:${name}`),
            rootNodeId,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    return { threadId, runId, rootNodeId };
  });

it.layer(layerTest)("a delegated task in a linked environment", (it) => {
  it.effect("is recorded on its parent without a child thread here, once", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seedLiveThread("records");
      const request = {
        type: "delegated_task.remote.request" as const,
        commandId: CommandId.make("command:remote-delegate:records"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parent.rootNodeId,
        task: "Run the suite there.",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild,
        completionWake: "always" as const,
      };
      yield* orchestrator.dispatch(request);
      yield* orchestrator.dispatch(request);
      const projection = yield* orchestrator.getThreadProjection(parent.threadId);
      assert.equal(projection.subagents.length, 1);
      const [task] = projection.subagents;
      assert.equal(task?.childThreadId, null);
      assert.deepEqual(task?.remoteChild, remoteChild);
      assert.deepEqual(task?.modelSelection, modelSelection);
      assert.equal(task?.status, "running");
      const item = projection.turnItems.find((candidate) => candidate.type === "subagent");
      assert.deepEqual(item?.type === "subagent" ? item.remoteChild : undefined, remoteChild);
      // No thread was created here for the child.
      assert.equal(yield* orchestrator.getThreadShell(remoteChild.threadId), null);
      const other = yield* seedLiveThread("records-no-task");
      const index = yield* (yield* ProjectionStore.ProjectionStoreV2).listActiveShellIndex();
      assert.isTrue(index.find((entry) => entry.id === parent.threadId)?.hasRemoteTasks);
      assert.isFalse(index.find((entry) => entry.id === other.threadId)?.hasRemoteTasks);
      // Nothing here can cancel the task there, so it must not block archiving.
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("command:archive:records"),
        threadId: parent.threadId,
      });
      const archived = yield* orchestrator.getThreadProjection(parent.threadId);
      assert.isNotNull(archived.thread.archivedAt);
      assert.equal(archived.runs[0]?.delegatedCompletion?.disposition, "disposed");
      assert.equal(archived.subagents[0]?.completionDelivery?.state, "disposed");
    }),
  );

  // It already runs there, so an old run that no longer decodes must not leave it untracked.
  it.effect("is recorded when a finished run of its parent cannot be read", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const parent = yield* seedLiveThread("broken-history");
      const now = yield* DateTime.now;
      const { runs } = yield* orchestrator.getThreadProjection(parent.threadId);
      const finishedRunId = RunId.make("run:broken-history:finished");
      yield* sink.write({
        commandId: CommandId.make("command:seed:broken-history:finished"),
        events: [
          {
            id: EventId.make("event:seed-run:broken-history:finished"),
            type: "run.updated",
            threadId: parent.threadId,
            runId: finishedRunId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...runs[0]!,
              id: finishedRunId,
              ordinal: 2,
              rootNodeId: null,
              status: "completed",
              completedAt: now,
            },
          },
        ],
      });
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}'
        WHERE run_id = ${finishedRunId}`;

      const recorded = yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("command:remote-delegate:broken-history"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parent.rootNodeId,
        task: "Run the suite there.",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild,
        completionWake: "always",
      });
      assert.isTrue(recorded.storedEvents.some(({ event }) => event.type === "subagent.updated"));
    }),
  );

  it.effect.each(["after", "before"] as const)(
    "matched %s its parent settled, its result wakes the parent only for a wait it already had",
    (matched) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const name = `settled-${matched}`;
        const parent = yield* seedLiveThread(name);
        const recorded = yield* orchestrator.dispatch({
          type: "delegated_task.remote.request",
          commandId: CommandId.make(`command:remote-delegate:${name}`),
          parentThreadId: parent.threadId,
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          task: "Run the suite there.",
          driver: ProviderDriverKind.make("remote"),
          modelSelection,
          completionWake: "always",
        });
        const taskId = recorded.storedEvents.flatMap(({ event }) =>
          event.type === "subagent.updated" ? [event.payload.id] : [],
        )[0]!;
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.hold",
          commandId: CommandId.make(`command:remote-hold:${name}`),
          parentThreadId: parent.threadId,
          taskId,
          progress: "Remote launch reconciliation in Box is on hold.",
        });
        const { runs } = yield* orchestrator.getThreadProjection(parent.threadId);
        const now = yield* DateTime.now;
        yield* sink.write({
          commandId: CommandId.make(`command:finish-run:${name}`),
          events: [
            {
              id: EventId.make(`event:finish-run:${name}`),
              type: "run.updated",
              threadId: parent.threadId,
              runId: parent.runId,
              occurredAt: now,
              payload: { ...runs[0]!, status: "completed", completedAt: now },
            },
          ],
        });
        const waiting = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === parent.threadId,
        );
        assert.deepInclude(waiting?.pendingBackgroundTasks?.[0], {
          taskId,
          awaitingRemoteMatch: true,
        });

        const settledAt = now;
        const matchedAt =
          matched === "after"
            ? DateTime.add(settledAt, { minutes: 5 })
            : DateTime.subtract(settledAt, { minutes: 5 });
        const bind = orchestrator.dispatch({
          type: "delegated_task.remote.bind",
          commandId: CommandId.make(`command:remote-bind:${name}`),
          parentThreadId: parent.threadId,
          taskId,
          remoteChild: { ...remoteChild, runId: RunId.make(`run:there:${name}`) },
        });
        const settle = orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make(`command:settle:${name}`),
          threadId: parent.threadId,
        });
        yield* matched === "after"
          ? settle.pipe(Effect.andThen(bind))
          : bind.pipe(Effect.andThen(settle));
        const offers = yield* Offers;
        yield* Ref.set(offers, []);
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make(`command:remote-complete:${name}`),
          parentThreadId: parent.threadId,
          taskId,
          status: "completed",
          result: "All tests pass on the box.",
          stoppedThere: "ran-out",
          matchedAt,
        });

        const projection = yield* orchestrator.getThreadProjection(parent.threadId);
        assert.deepInclude(projection.subagents[0], {
          status: "completed",
          result: "All tests pass on the box.",
        });
        assert.equal(
          projection.turnItems.find((item) => item.type === "subagent")?.status,
          "completed",
        );
        assert.isNotNull(projection.thread.settledAt);
        const closed = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === parent.threadId,
        );
        if (matched === "after") {
          assert.deepEqual(yield* Ref.get(offers), []);
          assert.equal(projection.subagents[0]?.completionDelivery?.state, "disposed");
          assert.deepEqual(closed?.pendingBackgroundTasks ?? [], []);
        } else {
          assert.equal((yield* Ref.get(offers)).length, 1);
          assert.equal(projection.subagents[0]?.completionDelivery?.state, "claimed");
        }
      }),
  );

  it.effect("wakes its parent with the result when it completes there", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seedLiveThread("completes");
      const recorded = yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("command:remote-delegate:completes"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parent.rootNodeId,
        task: "Run the suite there.",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild,
        completionWake: "always",
      });
      const taskEvent = recorded.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const taskId =
        taskEvent?.event.type === "subagent.updated" ? taskEvent.event.payload.id : undefined;
      assert.isDefined(taskId);
      // Until it completes, it is open, and a restarted follower picks it up.
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const openFor = projections.getOpenRemoteDelegatedTasks.pipe(
        Effect.map((open) => open.filter((task) => task.parentThreadId === parent.threadId)),
      );
      assert.deepEqual(yield* openFor, [{ parentThreadId: parent.threadId, taskId: taskId! }]);
      const offers = yield* Offers;
      yield* Ref.set(offers, []);
      const complete = (result: string) =>
        orchestrator.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make(`command:remote-complete:${result}`),
          parentThreadId: parent.threadId,
          taskId: taskId!,
          status: "completed",
          result,
          stoppedThere: "ran-out",
        });
      yield* complete("All 412 tests pass on the box.");
      // A second report is refused, so the first result stands.
      const late = yield* complete("A late, different answer.").pipe(Effect.flip);
      assert.equal(late._tag, "OrchestratorDispatchError");

      const projection = yield* orchestrator.getThreadProjection(parent.threadId);
      const task = projection.subagents.find((candidate) => candidate.id === taskId);
      assert.equal(task?.status, "completed");
      assert.equal(task?.result, "All 412 tests pass on the box.");
      // The live parent run claimed it, so task_status acknowledges it as for a local child.
      assert.equal(task?.completionDelivery?.state, "claimed");
      // Nothing is left for the follower to pick up after a restart.
      assert.deepEqual(yield* openFor, []);
      const item = projection.turnItems.find(
        (candidate) => candidate.type === "subagent" && candidate.subagentId === taskId,
      );
      assert.equal(item?.status, "completed");
      // The parent's live run is offered the delivery, as for a local child.
      const delivery = projection.runs.find((run) => run.id === parent.runId)?.delegatedCompletion
        ?.delivery;
      assert.deepEqual(delivery?.taskIds, [taskId]);
      const offered = yield* Ref.get(offers);
      assert.equal(offered.length, 1);
      assert.equal(offered[0]?.threadId, parent.threadId);

      // The task has finished, but the parent has not acknowledged its result yet.
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("command:archive:completes"),
        threadId: parent.threadId,
      });
      const archived = yield* orchestrator.getThreadProjection(parent.threadId);
      assert.equal(archived.subagents[0]?.result, task?.result);
      assert.equal(archived.subagents[0]?.completionDelivery?.state, "disposed");
      assert.isNull(archived.runs[0]?.delegatedCompletion?.delivery);
    }),
  );

  it.effect(
    "reserves before launch, cancels while held, and binds the late child without another completion",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* seedLiveParent("reserved");
        const request = {
          type: "delegated_task.remote.request" as const,
          commandId: CommandId.make("command:remote-reserve"),
          parentThreadId: parent.threadId,
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          task: "Await admission there.",
          driver: ProviderDriverKind.make("remote"),
          modelSelection,
        };
        yield* orchestrator.dispatch(request);
        yield* orchestrator.dispatch(request);
        const reserved = (yield* orchestrator.getThreadProjection(parent.threadId)).subagents[0]!;
        assert.equal(reserved.status, "running");
        assert.equal(reserved.remoteChild, undefined);
        assert.equal(reserved.result, null);
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make("command:cancel-reserved"),
          parentThreadId: parent.threadId,
          taskId: reserved.id,
          status: "cancelled",
          result: "Cancelled while admission was held.",
        });
        const cancelled = (yield* orchestrator.getThreadProjection(parent.threadId)).subagents[0]!;
        const bind = {
          type: "delegated_task.remote.bind" as const,
          commandId: CommandId.make("command:bind-reserved"),
          parentThreadId: parent.threadId,
          taskId: reserved.id,
          remoteChild: { ...remoteChild, runId: RunId.make("run:remote-original") },
        };
        yield* orchestrator.dispatch(bind);
        yield* orchestrator.dispatch(bind);
        const projection = yield* orchestrator.getThreadProjection(parent.threadId);
        assert.equal(projection.subagents.length, 1);
        const bound = projection.subagents[0]!;
        assert.equal(bound.status, "cancelled");
        assert.equal(bound.result, cancelled.result);
        assert.deepEqual(bound.completionDelivery, cancelled.completionDelivery);
        assert.equal(bound.remoteChild?.stoppedThere, false);
        assert.equal(bound.remoteChild?.runId, "run:remote-original");
        const conflict = yield* orchestrator
          .dispatch({
            ...bind,
            commandId: CommandId.make("command:bind-other-child"),
            remoteChild: { ...remoteChild, threadId: ThreadId.make("thread:other-child") },
          })
          .pipe(Effect.result);
        assert.equal(conflict._tag, "Failure");
      }),
  );

  it.effect.each([
    { ends: "started", queued: true },
    { ends: "completed", queued: true },
    { ends: "cancelled", queued: true },
    { ends: "bound", queued: undefined },
  ] as const)(
    "a reservation bound with queued $queued keeps its task, node and item agreed: $ends",
    ({ ends, queued }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* seedLiveParent(`queued-${ends}`);
        const id = (step: string) => CommandId.make(`command:queued-${ends}:${step}`);
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.request",
          commandId: id("reserve"),
          parentThreadId: parent.threadId,
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          task: "Run after the current work there.",
          driver: ProviderDriverKind.make("remote"),
          modelSelection,
        });
        const taskId = (yield* orchestrator.getThreadProjection(parent.threadId)).subagents[0]!.id;
        const states = Effect.map(
          orchestrator.getThreadProjection(parent.threadId),
          ({ subagents, nodes, turnItems }) => [
            subagents.find((task) => task.id === taskId)?.status,
            nodes.find((node) => node.id === taskId)?.status,
            turnItems.find((item) => item.type === "subagent" && item.subagentId === taskId)
              ?.status,
          ],
        );
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.bind",
          commandId: id("bind"),
          parentThreadId: parent.threadId,
          taskId,
          remoteChild: { ...remoteChild, runId: RunId.make(`run:queued-${ends}`) },
          ...(queued === undefined ? {} : { queued }),
        });
        const bound = queued ? "pending" : "running";
        assert.deepEqual(yield* states, [bound, bound, bound]);
        if (ends === "bound") return;
        yield* orchestrator.dispatch(
          ends === "started"
            ? {
                type: "delegated_task.remote.start",
                commandId: id("start"),
                parentThreadId: parent.threadId,
                taskId,
              }
            : {
                type: "delegated_task.remote.complete",
                commandId: id("end"),
                parentThreadId: parent.threadId,
                taskId,
                status: ends,
                result: "Ended before its start was seen.",
              },
        );
        const status = ends === "started" ? "running" : ends;
        assert.deepEqual(yield* states, [status, status, status]);
        const { subagents } = yield* orchestrator.getThreadProjection(parent.threadId);
        if (ends === "started")
          assert.equal(subagents[0]?.progress, "Running in the linked environment.");
      }),
  );
});

it.effect("keeps a remotely delegated worker open until its restart continuation settles", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sink = yield* EventSink.EventSinkV2;
    const { threadId, runId } = yield* seedLiveThread("restart", {
      environmentId: EnvironmentId.make("environment:laptop"),
      threadId: ThreadId.make("thread:parent"),
      title: "Parent",
    });
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    const continuationId = RunId.make("run:continuation");
    const effectId = `effect:restart-continuation:${continuationId}`;
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:restart-prepare"),
        threadId,
        request: { type: "provider-runtime.continue", sourceRunId: continuationId },
      },
    ]);
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make("event:shutdown"),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: { ...run, status: "cancelled", completedAt: now },
        },
        // A second restart cancelled the continuation before its provider started.
        {
          id: EventId.make("event:second-shutdown"),
          type: "run.updated",
          threadId,
          runId: continuationId,
          occurredAt: now,
          payload: {
            ...run,
            id: continuationId,
            ordinal: 2,
            userMessageId: MessageId.make("message:continuation"),
            rootNodeId: null,
            restartContinuationOfRunId: runId,
            status: "cancelled",
            startedAt: null,
            completedAt: now,
          },
        },
      ],
    });
    const autoSettle = (phase: string) =>
      orchestrator.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make(`command:auto-settle:${phase}`),
        threadId,
        snapshotAt: now,
      });
    const workerId = "worker";
    for (const phase of ["pending", "running"]) {
      if (phase === "running") yield* outbox.claimNext({ workerId });
      const error = yield* autoSettle(phase).pipe(Effect.flip);
      assert.instanceOf(error, Orchestrator.OrchestratorDispatchError);
    }
    assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.settledAt);

    assert.isTrue(yield* outbox.succeed({ effectId, workerId }));
    yield* autoSettle("done");
    assert.isNotNull((yield* orchestrator.getThreadProjection(threadId)).thread.settledAt);
  }).pipe(Effect.provide(layerTest)),
);
