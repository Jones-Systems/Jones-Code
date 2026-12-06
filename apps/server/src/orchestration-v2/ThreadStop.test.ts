import {
  readStopAfterRemoteReservation,
  recoveryStartParentAllowed,
  scopedTaskStartAllowed,
} from "../jones/provider/RecoveryStartParentStop.ts";
import { makeCancellationStore } from "../jones/mcp/userResponseRequest/CancellationStore.ts";
import { makeJonesTablePresence } from "../jones/persistence/JonesTablePresence.ts";
import {
  makeTaskStopStore,
  readStopFailoverContinuations,
  ScopedTaskStop,
  TASK_OWNED_STOP_RECEIPT,
} from "../jones/remoteDelegation/StopScope.ts";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  CheckpointScopeId,
  ContextTransferId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CLAUDE_PROVIDER } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { OrchestrationEffectRequestV2 } from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { pendingStoppedDelegatedTasks } from "./RestartBackgroundNote.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const makeLayerTest = (provider = adapter) =>
  ThreadManagementService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerDatabase,
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(layerDatabase),
        ),
        EventStore.layer.pipe(Layer.provide(layerDatabase)),
        EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
        ProviderReplayHarness.layerWithRegistry(
          { name: "thread-stop" },
          ProviderAdapterRegistry.layerFromAdapters([provider]),
          { databaseLayer: layerDatabase, runEffectWorker: false },
        ),
      ),
    ),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  );

const layerTest = makeLayerTest();

const encodeEffectRequest = Schema.encodeSync(Schema.fromJsonString(OrchestrationEffectRequestV2));

const pullRequest = (number: number) => ({
  host: "github.com",
  repository: "pingdotgg/t3code",
  number,
});

const createWatchingThread = (threadId: ThreadId, number: number) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:thread-stop"),
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* watch(threadId, number);
  });

const watch = (threadId: ThreadId, number: number) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make(`watch:${threadId}:${number}`),
      threadId,
      ...pullRequest(number),
      watching: true,
      link: { url: `https://github.com/pingdotgg/t3code/pull/${number}`, source: "agent" },
    });
  });

const send = (threadId: ThreadId, text: string, type: "start_immediately" | "queue_after_active") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}:${text}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${text}`),
      text,
      attachments: [],
      dispatchMode: { type },
      createdBy: "user",
      creationSource: "web",
    });
  });

const delegate = (parentThreadId: ThreadId, task: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`delegate:${task}`),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const projection = yield* orchestrator.getThreadProjection(parentThreadId);
    return projection.subagents.find((candidate) => candidate.prompt === task)!.childThreadId!;
  });

const threadState = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* orchestrator.getThreadProjection(threadId);
    return {
      runs: projection.runs.map((run) => `${run.status}${run.queueHeld === true ? ":held" : ""}`),
      watched: (projection.thread.pullRequests ?? [])
        .filter((link) => link.watch !== undefined)
        .map((link) => link.number),
    };
  });

it.effect.each(["unclaimed start", "claimed start", "manual restart"] as const)(
  "task Stop settles only with evidence for the original attempt after %s",
  (scenario) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make(`thread:owned-stop:${scenario}`);
      yield* createWatchingThread(threadId, 31);
      yield* send(threadId, "original", "start_immediately");
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = projection.runs[0]!;
      const attempt = projection.attempts[0]!;
      const now = yield* DateTime.now;
      const turn = {
        id: ProviderTurnId.make(`turn:owned-stop:${scenario}`),
        providerThreadId: attempt.providerThreadId,
        runAttemptId: attempt.id,
        nodeId: attempt.rootNodeId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running" as const,
        startedAt: now,
        completedAt: null,
      };
      const apply = (
        id: string,
        event: Omit<OrchestrationV2DomainEvent, "id" | "occurredAt" | "threadId">,
      ) =>
        projections.apply({
          ...event,
          id: EventId.make(`event:${threadId}:${id}`),
          threadId,
          runId: run.id,
          occurredAt: now,
        } as OrchestrationV2DomainEvent);
      const replacement = RunAttemptId.make(`attempt:${threadId}:manual`);
      if (scenario === "manual restart") {
        yield* apply("original-turn", { type: "provider-turn.updated", payload: turn });
        yield* apply("replacement", {
          type: "run-attempt.created",
          payload: {
            ...attempt,
            id: replacement,
            reason: "steering_restart",
            attemptOrdinal: attempt.attemptOrdinal + 1,
          },
        });
        yield* apply("replacement-active", {
          type: "run.updated",
          payload: { ...run, activeAttemptId: replacement },
        });
      }
      const commandId = CommandId.make(`command:${threadId}:stop`);
      if (scenario === "claimed start") {
        yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'running',
          attempt_count = 1, lease_owner = 'fixture'
          WHERE thread_id = ${threadId} AND effect_type = 'provider-turn.start'`;
      }
      const stop = orchestrator.dispatch({ type: "thread.stop", threadId, commandId }).pipe(
        Effect.provideService(ScopedTaskStop, {
          kind: "linked",
          originalRunId: run.id,
          verify: () => Effect.succeed(true),
        }),
      );
      const receipt = yield* stop;
      const confirmed = makeTaskStopStore(sql).confirmed(threadId, commandId);
      assert.equal(yield* confirmed, scenario === "unclaimed start");
      if (scenario === "unclaimed start") return;
      if (scenario === "manual restart") {
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.activeAttemptId,
          replacement,
        );
        assert.isEmpty(
          yield* sql`SELECT 1 FROM orchestration_v2_effect_outbox
          WHERE command_id = ${commandId} AND effect_type = 'provider-turn.interrupt-owned'`,
        );
      }
      yield* apply("terminal-turn", {
        type: "provider-turn.updated",
        payload: { ...turn, status: "interrupted", completedAt: now },
      });
      assert.isFalse(yield* confirmed);
      yield* apply("provider-settled", {
        type: "run-attempt.updated",
        payload: {
          ...attempt,
          providerTurnId: turn.id,
          status: "interrupted",
          completedAt: now,
          providerSettlement: {
            runAttemptId: attempt.id,
            providerTurnId: turn.id,
            status: "interrupted",
            completedAt: now,
          },
        },
      });
      assert.equal((yield* stop).sequence, receipt.sequence);
      assert.isTrue(yield* confirmed);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["witnessed exit", "loss of a legacy shell"] as const)(
  "task Stop requires a closed Cursor shell roster and handles %s",
  (outcome) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:owned-stop:unconfirmed-shell");
      yield* createWatchingThread(threadId, 31);
      yield* send(threadId, "original", "start_immediately");
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = projection.runs[0]!;
      const attempt = projection.attempts[0]!;
      const provider = {
        ...projection.providerThreads.find(({ id }) => id === attempt.providerThreadId)!,
        driver: ProviderDriverKind.make("cursor"),
        providerSessionId: ProviderSessionId.make("session:owned-stop:cursor"),
      };
      const now = yield* DateTime.now;
      const commandId = CommandId.make("command:owned-stop:unconfirmed-shell");
      yield* projections.apply({
        id: EventId.make("event:owned-stop:unconfirmed-shell:run"),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "completed", completedAt: now },
      });
      const stop = orchestrator.dispatch({ type: "thread.stop", threadId, commandId }).pipe(
        Effect.provideService(ScopedTaskStop, {
          kind: "linked",
          originalRunId: run.id,
          verify: () => Effect.succeed(true),
        }),
      );
      const shell = { taskId: "shell", runId: run.id };
      const providerUpdate = (name: string, payload: typeof provider) =>
        projections.apply({
          id: EventId.make(`event:owned-stop:unconfirmed-shell:${name}`),
          type: "provider-thread.updated",
          threadId,
          occurredAt: now,
          payload,
        });
      const turn = {
        id: ProviderTurnId.make("turn:owned-stop:unconfirmed-shell"),
        providerThreadId: provider.id,
        runAttemptId: attempt.id,
        nodeId: attempt.rootNodeId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
      };
      yield* providerUpdate("initial-roster", provider);
      yield* projections.apply({
        id: EventId.make("event:owned-stop:shell-roster-turn"),
        type: "provider-turn.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: turn,
      });
      yield* projections.apply({
        id: EventId.make("event:owned-stop:cursor-provider-settled"),
        type: "run-attempt.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          ...attempt,
          status: "completed",
          completedAt: now,
          providerTurnId: turn.id,
          providerSettlement: {
            runAttemptId: attempt.id,
            providerTurnId: turn.id,
            status: "completed",
            completedAt: now,
          },
        },
      });
      const first = yield* stop;
      const stopStore = makeTaskStopStore(sql);
      const confirmed = stopStore.confirmed(threadId, commandId);
      assert.isFalse(yield* confirmed);
      const sealed = {
        id: EventId.make("event:owned-stop:unconfirmed-shell:shell-start-arrives"),
        type: "provider-thread.updated" as const,
        threadId,
        occurredAt: now,
        payload: {
          ...provider,
          pendingBackgroundTasks: [
            { ...shell, kind: "command" as const, attemptId: attempt.id },
            {
              taskId: "unrelated-shell",
              kind: "command" as const,
              runId: RunId.make("run:unrelated-shell"),
              attemptId: RunAttemptId.make("attempt:unrelated-shell"),
            },
          ],
        },
      };
      const sink = yield* EventSink.EventSinkV2;
      const publishRoster = (event: typeof sealed) =>
        sink.writeIfRunCurrent({
          threadId,
          runId: run.id,
          activeAttemptId: attempt.id,
          expectedStatus: "completed",
          backgroundShellRosterClosedFor: attempt.id,
          events: [event],
        });
      assert.isTrue((yield* publishRoster(sealed)).committed);
      assert.isTrue(
        (yield* publishRoster({
          ...sealed,
          id: EventId.make("event:owned-stop:unconfirmed-shell:repeat-roster"),
        })).committed,
      );
      assert.isFalse(yield* confirmed);
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const controls = (yield* outbox.listByCommandId(commandId)).filter(
        ({ request }) => request.type === "provider-turn.interrupt-owned",
      );
      assert.lengthOf(controls, 1);
      yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start"],
        reason: "Fixture already projected the completed provider start.",
      });
      const workerId = "owned-shell-stop";
      const claim = Option.getOrThrow(yield* outbox.claimNext({ workerId, urgentOnly: true }));
      assert.deepEqual(claim.request, {
        type: "provider-turn.interrupt-owned",
        providerThreadId: provider.id,
        providerSessionId: provider.providerSessionId,
        providerTurnId: turn.id,
        runId: run.id,
        attemptId: attempt.id,
        backgroundTaskId: shell.taskId,
      });
      if (outcome === "loss of a legacy shell") {
        yield* providerUpdate("worker-lost", {
          ...provider,
          pendingBackgroundTasks: [],
          unconfirmedBackgroundTasks: [shell],
        });
      }
      yield* providerUpdate("later-roster", { ...provider, pendingBackgroundTasks: [] });
      const after = yield* orchestrator.getThreadProjection(threadId);
      const updatedProvider = after.providerThreads.find(({ id }) => id === provider.id)!;
      assert.isEmpty(updatedProvider.pendingBackgroundTasks ?? []);
      assert.deepEqual(
        updatedProvider.unconfirmedBackgroundTasks ?? [],
        outcome === "loss of a legacy shell" ? [shell] : [],
      );
      assert.equal((yield* stop).sequence, first.sequence);
      assert.isFalse(yield* confirmed);
      assert.isTrue(yield* outbox.succeed({ effectId: claim.id, workerId, claim }));
      assert.equal(yield* confirmed, outcome === "witnessed exit");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a delayed task Stop preserves unrelated runs, queued input and the watch", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const threadId = ThreadId.make("thread:owned-stop-delayed");
    yield* createWatchingThread(threadId, 31);
    yield* send(threadId, "original", "start_immediately");
    const [original] = (yield* orchestrator.getThreadProjection(threadId)).runs;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:owned-stop-original-completed"),
      type: "run.updated",
      threadId,
      runId: original!.id,
      occurredAt: now,
      payload: { ...original!, status: "completed", completedAt: now },
    });
    yield* send(threadId, "unrelated", "start_immediately");
    yield* send(threadId, "queued", "queue_after_active");
    const successor = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
    const at = DateTime.formatIso(now);
    yield* sql`INSERT INTO jones_thread_result_dependencies
      (dependency_id,waiter_thread_id,waiter_run_id,target_thread_id,target_label,
       operation_id,state,observation_json,changed_sequence,created_at,updated_at)
      VALUES ('successor-wait',${threadId},${successor.id},'receiver','Receiver',
       'successor-operation','awaiting','{}',0,${at},${at}),
       ('original-wait',${threadId},${original!.id},'receiver','Receiver',
       'original-operation','resolved','{}',0,${at},${at})`;
    const waits = () => sql`SELECT dependency_id, state FROM jones_thread_result_dependencies
      WHERE waiter_thread_id=${threadId} ORDER BY dependency_id`;
    const waiterGeneration = () => sql`SELECT generation FROM jones_thread_result_fences
      WHERE origin_environment_id='local-waiter' AND operation_id=${threadId}`;
    const command = {
      type: "thread.stop",
      commandId: CommandId.make("command:owned-stop-delayed"),
      threadId,
    } as const;
    const stop = orchestrator.dispatch(command).pipe(
      Effect.provideService(ScopedTaskStop, {
        kind: "linked",
        originalRunId: original!.id,
        verify: () => Effect.succeed(true),
      }),
    );
    const applied = yield* stop;
    assert.equal((yield* stop).sequence, applied.sequence);
    assert.deepEqual(yield* waits(), [
      { dependency_id: "original-wait", state: "released" },
      { dependency_id: "successor-wait", state: "awaiting" },
    ]);
    assert.isEmpty(yield* waiterGeneration());
    const receipt = yield* receipts.getByCommandId(command.commandId);
    assert.equal(receipt._tag === "Some" && receipt.value.commandType, TASK_OWNED_STOP_RECEIPT);
    assert.deepEqual(yield* threadState(threadId), {
      runs: ["completed", "starting", "queued"],
      watched: [31],
    });
    yield* orchestrator.dispatch({
      ...command,
      commandId: CommandId.make("command:whole-thread-stop"),
    });
    assert.deepEqual(yield* waits(), [
      { dependency_id: "original-wait", state: "released" },
      { dependency_id: "successor-wait", state: "released" },
    ]);
    assert.deepEqual(yield* waiterGeneration(), [{ generation: 1 }]);
    assert.deepEqual(yield* threadState(threadId), {
      runs: ["completed", "interrupted", "queued:held"],
      watched: [],
    });
  }).pipe(Effect.provide(layerTest)),
);

const descendantCompletions = [
  "before",
  "after",
  "queued",
  "promotion-race",
  "pruned",
  "pruned-promotion",
  "replacement-promotion",
] as const;

it.effect.each(descendantCompletions)(
  "task Stop preserves a younger descendant that completes %s fan-out",
  (completion) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const parentId = ThreadId.make("thread:owned-stop-parent");
      yield* createWatchingThread(parentId, 32);
      yield* send(parentId, "original", "start_immediately");
      const intermediate =
        completion === "pruned-promotion"
          ? yield* delegate(parentId, "intermediate subagent")
          : undefined;
      const capturedChild = yield* delegate(intermediate ?? parentId, "captured subagent");
      const ownedGrandchild = yield* delegate(capturedChild, "captured nested subagent");
      const replacement = completion === "replacement-promotion";
      const promotionRace =
        replacement || completion === "promotion-race" || completion === "pruned-promotion";
      const queuedWake = completion === "queued" || promotionRace;
      const completesAfterStop = completion === "after" || completion === "pruned";
      const [original] = (yield* orchestrator.getThreadProjection(parentId)).runs;
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:owned-stop-parent-completed"),
        type: "run.updated",
        threadId: parentId,
        runId: original!.id,
        occurredAt: now,
        payload: { ...original!, status: "completed", completedAt: now },
      });
      yield* send(parentId, "unrelated", "start_immediately");
      const laterChild = yield* delegate(parentId, "unrelated subagent");
      const [ownedGrandchildRun] = (yield* orchestrator.getThreadProjection(ownedGrandchild)).runs;
      const reserveRemote = (key: string) =>
        Effect.gen(function* () {
          const commandId = CommandId.make(key);
          yield* orchestrator.dispatch({
            type: "delegated_task.remote.request",
            commandId,
            parentThreadId: ownedGrandchild,
            parentRunId: ownedGrandchildRun!.id,
            parentNodeId: ownedGrandchildRun!.rootNodeId!,
            task: key,
            driver: ProviderDriverKind.make("remote"),
            modelSelection,
            completionWake: "always",
          });
          const task = (yield* orchestrator.getThreadProjection(ownedGrandchild)).subagents.find(
            (candidate) => candidate.prompt === key,
          )!;
          return readStopAfterRemoteReservation(
            sql,
            ownedGrandchild,
            commandId,
            task.id,
            ownedGrandchildRun!.id,
          );
        });
      const olderReservationStopped =
        completion === "after"
          ? yield* reserveRemote("command:older-remote-reservation")
          : undefined;
      let replacementGrandchild: ThreadId | undefined;
      if (replacement) {
        const child = yield* orchestrator.getThreadProjection(capturedChild);
        const [run] = child.runs;
        const [first] = child.attempts;
        assert.ok(run);
        assert.ok(first);
        const attemptId = RunAttemptId.make("attempt:descendant-manual-replacement");
        const rootNodeId = NodeId.make("node:descendant-manual-replacement");
        const start = child.nodes.find(({ id }) => id === first.rootNodeId)!;
        yield* projections.apply({
          id: EventId.make("event:descendant-replacement-attempt"),
          type: "run-attempt.created",
          threadId: capturedChild,
          occurredAt: now,
          payload: {
            ...first,
            id: attemptId,
            rootNodeId,
            reason: "steering_restart",
            attemptOrdinal: 2,
          },
        });
        yield* projections.apply({
          id: EventId.make("event:descendant-replacement-node"),
          type: "node.updated",
          threadId: capturedChild,
          occurredAt: now,
          payload: { ...start, id: rootNodeId, rootNodeId },
        });
        yield* projections.apply({
          id: EventId.make("event:descendant-replacement-run"),
          type: "run.updated",
          threadId: capturedChild,
          occurredAt: now,
          payload: { ...run, rootNodeId, activeAttemptId: attemptId },
        });
        replacementGrandchild = yield* delegate(
          capturedChild,
          "replacement child born before Stop",
        );
      }
      const commandId = CommandId.make("command:owned-stop-parent");
      yield* orchestrator.dispatch({ type: "thread.stop", commandId, threadId: parentId }).pipe(
        Effect.provideService(ScopedTaskStop, {
          kind: "linked",
          originalRunId: original!.id,
          verify: () => Effect.succeed(true),
        }),
      );
      const lateGrandchild =
        replacementGrandchild ?? (yield* delegate(capturedChild, "nested subagent born later"));
      const newerReservationStopped =
        completion === "after"
          ? yield* reserveRemote("command:newer-remote-reservation")
          : undefined;
      const parent = yield* orchestrator.getThreadProjection(parentId);
      const taskIds = parent.subagents
        .filter((task) => task.childThreadId === (intermediate ?? capturedChild))
        .map(({ id }) => id);
      assert.lengthOf(taskIds, 1);
      const allowed = (threadId: ThreadId) =>
        Effect.gen(function* () {
          const [run] = (yield* orchestrator.getThreadProjection(threadId)).runs;
          return (
            (yield* sql`SELECT 1 WHERE ${recoveryStartParentAllowed(
              sql,
              sql`${threadId}`,
              sql`${run!.id}`,
            )}`).length !== 0
          );
        });
      assert.equal(yield* allowed(capturedChild), replacement);
      assert.isFalse(yield* allowed(ownedGrandchild));
      assert.isTrue(yield* allowed(laterChild));
      assert.isTrue(yield* allowed(lateGrandchild));
      if (completion === "pruned") {
        // The child follow-up's scope survives, but its nested task update no longer does.
        yield* sql`DELETE FROM orchestration_events
          WHERE stream_id = ${capturedChild} AND event_type = 'subagent.updated'
            AND json_extract(payload_json, '$.childThreadId') = ${ownedGrandchild}`;
      }
      if (intermediate !== undefined) {
        yield* sql`DELETE FROM orchestration_events WHERE
          (stream_id = ${intermediate} AND event_type = 'subagent.updated'
            AND json_extract(payload_json, '$.childThreadId') = ${capturedChild})
          OR (stream_id IN (${capturedChild}, ${ownedGrandchild}) AND event_type = 'run.created')`;
        assert.isFalse(yield* allowed(capturedChild));
        assert.isFalse(yield* allowed(ownedGrandchild));
        assert.isTrue(yield* allowed(lateGrandchild));
      }
      const finishRun = (threadId: ThreadId) =>
        Effect.gen(function* () {
          const [run] = (yield* orchestrator.getThreadProjection(threadId)).runs;
          yield* projections.apply({
            id: EventId.make(`event:fixture-completed:${threadId}`),
            type: "run.updated",
            threadId,
            runId: run!.id,
            occurredAt: now,
            payload: { ...run!, status: "completed", completedAt: now },
          });
          return run!.id;
        });
      if (!completesAfterStop) {
        yield* orchestrator.recoverDelegatedTask(ownedGrandchild, {
          sourceRunId: yield* finishRun(ownedGrandchild),
        });
        const parentRunId = yield* finishRun(capturedChild);
        if (queuedWake)
          yield* send(capturedChild, "unrelated work holds the queue", "start_immediately");
        const child = yield* orchestrator.getThreadProjection(capturedChild);
        const delivery = child.runs[0]!.delegatedCompletion!.delivery!;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make("command:starting-older-wake"),
          threadId: capturedChild,
          messageId: delivery.messageId,
          text: "Earlier nested task completed",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
          delegatedCompletion: {
            parentRunId,
            generation: delivery.generation,
            taskIds: delivery.taskIds,
          },
        });
        if (completion === "before") yield* orchestrator.resumeQueuedRuns;
        assert.deepEqual(
          (yield* threadState(capturedChild)).runs,
          completion === "before" ? ["completed", "starting"] : ["completed", "starting", "queued"],
        );
        yield* orchestrator.recoverDelegatedTask(lateGrandchild, {
          sourceRunId: yield* finishRun(lateGrandchild),
        });
        const pending = (yield* orchestrator.getThreadProjection(capturedChild)).subagents.find(
          (task) => task.childThreadId === lateGrandchild,
        );
        assert.equal(
          pending?.completionDelivery?.state,
          completion === "before" ? "pending" : "claimed",
        );
        if (queuedWake)
          assert.equal(
            (yield* orchestrator.getThreadProjection(capturedChild)).runs[0]?.delegatedCompletion
              ?.delivery?.taskIds.length,
            2,
          );
        if (promotionRace) {
          const active = (yield* orchestrator.getThreadProjection(capturedChild)).runs.find(
            (run) => run.status === "starting",
          )!;
          yield* projections.apply({
            id: EventId.make("event:owned-stop-unrelated-completed"),
            type: "run.updated",
            threadId: capturedChild,
            runId: active.id,
            occurredAt: now,
            payload: { ...active, status: "completed", completedAt: now },
          });
          yield* orchestrator.resumeQueuedRuns;
          assert.deepEqual((yield* threadState(capturedChild)).runs, [
            "completed",
            "completed",
            "queued",
          ]);
        }
      }
      yield* threads.stopDelegatedTasks({ threadId: parentId, commandId, ownedTaskIds: taskIds });
      if (intermediate !== undefined) {
        const fanout = (yield* outbox.listByThreadId(intermediate)).find(
          (effect) => effect.request.type === "delegated-tasks.stop-owned",
        );
        assert.equal(fanout?.request.type, "delegated-tasks.stop-owned");
        if (fanout?.request.type !== "delegated-tasks.stop-owned") return;
        yield* threads.stopDelegatedTasks({
          threadId: intermediate,
          commandId: fanout.commandId,
          ownedTaskIds: fanout.request.taskIds,
          rootStop: fanout.request.rootStop,
        });
      }
      const nested = (yield* outbox.listByThreadId(capturedChild)).find(
        (effect) => effect.request.type === "delegated-tasks.stop-owned",
      );
      assert.equal(nested?.request.type, "delegated-tasks.stop-owned");
      if (nested?.request.type !== "delegated-tasks.stop-owned") return;
      if (olderReservationStopped !== undefined && newerReservationStopped !== undefined) {
        assert.deepEqual(yield* olderReservationStopped, [{ stopped: 1 }]);
        assert.deepEqual(yield* newerReservationStopped, [{ stopped: 0 }]);
      }
      yield* threads.stopDelegatedTasks({
        threadId: capturedChild,
        commandId: nested.commandId,
        ownedTaskIds: nested.request.taskIds,
        rootStop: nested.request.rootStop,
      });
      assert.deepEqual(
        (yield* threadState(capturedChild)).runs,
        completesAfterStop
          ? ["interrupted"]
          : promotionRace
            ? ["completed", "completed", "starting"]
            : queuedWake
              ? ["completed", "starting", "queued"]
              : ["completed", "interrupted"],
      );
      assert.deepEqual((yield* threadState(ownedGrandchild)).runs, [
        completesAfterStop ? "interrupted" : "completed",
      ]);
      assert.deepEqual((yield* threadState(laterChild)).runs, ["starting"]);
      if (completesAfterStop) {
        assert.deepEqual((yield* threadState(lateGrandchild)).runs, ["starting"]);
        yield* orchestrator.recoverDelegatedTask(lateGrandchild, {
          sourceRunId: yield* finishRun(lateGrandchild),
        });
      }
      const child = yield* orchestrator.getThreadProjection(capturedChild);
      const lateTask = child.subagents.find((task) => task.childThreadId === lateGrandchild)!;
      assert.equal(lateTask.status, "completed");
      assert.equal(lateTask.completionDelivery?.state, "claimed");
      const survivingDelivery = child.runs[0]?.delegatedCompletion?.delivery;
      assert.deepEqual(survivingDelivery?.taskIds, [lateTask.id]);
      if (queuedWake) {
        const wake = child.messages.find(({ id }) => id === survivingDelivery?.messageId);
        assert.deepEqual(wake?.delegatedCompletion?.taskIds, [lateTask.id]);
      }
      assert.include(
        yield* projections.getRecoveryThreadIds("delegated-completions"),
        capturedChild,
      );
      assert.deepEqual(yield* threadState(parentId), {
        runs: ["completed", "starting"],
        watched: [32],
      });
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "keeps the root Stop pending after local fan-out until a linked descendant confirms",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const scope = makeTaskStopStore(yield* SqlClient.SqlClient);
      const parent = ThreadId.make("thread:owned-stop-linked-descendant");
      yield* createWatchingThread(parent, 38);
      yield* send(parent, "original", "start_immediately");
      const child = yield* delegate(parent, "intermediate local task");
      const [childRun] = (yield* orchestrator.getThreadProjection(child)).runs;
      yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("command:linked-descendant-reserve"),
        parentThreadId: child,
        parentRunId: childRun!.id,
        parentNodeId: childRun!.rootNodeId!,
        driver: ProviderDriverKind.make("remote"),
        task: "Linked descendant",
        modelSelection,
      });
      const [task] = (yield* orchestrator.getThreadProjection(child)).subagents;
      yield* orchestrator.dispatch({
        type: "delegated_task.remote.bind",
        commandId: CommandId.make("command:linked-descendant-bind"),
        parentThreadId: child,
        taskId: task!.id,
        remoteChild: {
          environmentId: EnvironmentId.make("environment:linked-descendant"),
          threadId: ThreadId.make("thread:linked-descendant"),
          runId: RunId.make("run:linked-descendant"),
          label: "Linked descendant",
        },
      });
      const commandId = CommandId.make("command:root-stop-linked-descendant");
      const parentProjection = yield* orchestrator.getThreadProjection(parent);
      yield* orchestrator.dispatch({ type: "thread.stop", threadId: parent, commandId }).pipe(
        Effect.provideService(ScopedTaskStop, {
          kind: "linked",
          originalRunId: parentProjection.runs[0]!.id,
          verify: () => Effect.succeed(true),
        }),
      );
      for (const threadId of [parent, child]) {
        const fanout = (yield* outbox.listByThreadId(threadId)).find(
          ({ request }) => request.type === "delegated-tasks.stop-owned",
        );
        assert.equal(fanout?.request.type, "delegated-tasks.stop-owned");
        if (fanout?.request.type !== "delegated-tasks.stop-owned") return;
        yield* threads.stopDelegatedTasks({
          threadId,
          commandId: fanout.commandId,
          ownedTaskIds: fanout.request.taskIds,
          rootStop: fanout.request.rootStop,
        });
        yield* scope.confirmEffect(fanout.commandId);
      }
      assert.isFalse(yield* scope.confirmed(parent, commandId));
      const [stopped] = (yield* orchestrator.getThreadProjection(child)).subagents;
      assert.equal(stopped?.status, "interrupted");
      assert.isString(stopped?.result);
      yield* orchestrator.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make("command:linked-descendant-stop-confirmed"),
        parentThreadId: child,
        taskId: task!.id,
        status: "interrupted",
        result: stopped!.result!,
        stoppedThere: "stopped",
        stopCount: stopped!.remoteChild?.stopCount ?? 0,
      });
      assert.isTrue(yield* scope.confirmed(parent, commandId));
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a manual restart keeps scoped Stop on the original attempt's descendants", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const parent = ThreadId.make("thread:owned-stop-manual-restart");
    yield* createWatchingThread(parent, 33);
    yield* send(parent, "original", "start_immediately");
    const child = yield* delegate(parent, "task later restarted manually");
    const originalGrandchild = yield* delegate(child, "delegate of the original attempt");
    const projection = yield* orchestrator.getThreadProjection(child);
    const [run] = projection.runs;
    const originalAttempt = projection.attempts.find(
      (attempt) => attempt.id === run!.activeAttemptId,
    )!;
    const reserveRemote = (key: string, parentNodeId: NodeId) =>
      Effect.gen(function* () {
        const commandId = CommandId.make(key);
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.request",
          commandId,
          parentThreadId: child,
          parentRunId: run!.id,
          parentNodeId,
          task: key,
          driver: ProviderDriverKind.make("remote"),
          modelSelection,
          completionWake: "always",
        });
        const task = (yield* orchestrator.getThreadProjection(child)).subagents.find(
          (candidate) => candidate.prompt === key,
        )!;
        return readStopAfterRemoteReservation(sql, child, commandId, task.id, run!.id);
      });
    const originalReservation = yield* reserveRemote(
      "command:original-reservation",
      originalAttempt.rootNodeId,
    );
    const manualId = RunAttemptId.make("attempt:manual-restart");
    const manualRoot = NodeId.make("node:manual-restart");
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:manual-restart-attempt"),
      type: "run-attempt.created",
      threadId: child,
      runId: run!.id,
      occurredAt: now,
      payload: {
        ...originalAttempt,
        id: manualId,
        rootNodeId: manualRoot,
        reason: "steering_restart",
        attemptOrdinal: originalAttempt.attemptOrdinal + 1,
      },
    });
    yield* projections.apply({
      id: EventId.make("event:manual-restart-root"),
      type: "node.updated",
      threadId: child,
      runId: run!.id,
      occurredAt: now,
      payload: {
        ...projection.nodes.find(({ id }) => id === run!.rootNodeId)!,
        id: manualRoot,
        rootNodeId: manualRoot,
      },
    });
    yield* projections.apply({
      id: EventId.make("event:manual-restart-active"),
      type: "run.updated",
      threadId: child,
      runId: run!.id,
      occurredAt: now,
      payload: { ...run!, activeAttemptId: manualId, rootNodeId: manualRoot },
    });
    const grandchild = yield* delegate(child, "delegate of the manual attempt");
    const manualReservation = yield* reserveRemote("command:manual-reservation", manualRoot);
    const [original] = (yield* orchestrator.getThreadProjection(parent)).runs;
    yield* orchestrator
      .dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:owned-stop-before-manual-grandchild-start"),
        threadId: parent,
      })
      .pipe(
        Effect.provideService(ScopedTaskStop, {
          kind: "linked",
          originalRunId: original!.id,
          verify: () => Effect.succeed(true),
        }),
      );
    assert.deepEqual(yield* originalReservation, [{ stopped: 1 }]);
    assert.deepEqual(yield* manualReservation, [{ stopped: 0 }]);
    const [originalDescendant] = (yield* orchestrator.getThreadProjection(originalGrandchild)).runs;
    assert.isEmpty(
      yield* sql`SELECT 1 WHERE ${recoveryStartParentAllowed(
        sql,
        sql`${originalGrandchild}`,
        sql`${originalDescendant!.id}`,
      )}`,
    );
    const [descendant] = (yield* orchestrator.getThreadProjection(grandchild)).runs;
    assert.lengthOf(
      yield* sql`SELECT 1 WHERE ${recoveryStartParentAllowed(
        sql,
        sql`${grandchild}`,
        sql`${descendant!.id}`,
      )}`,
      1,
    );
    for (const threadId of [parent, child]) {
      const fanout = (yield* outbox.listByThreadId(threadId)).find(
        ({ request }) => request.type === "delegated-tasks.stop-owned",
      );
      assert.ok(fanout?.request.type === "delegated-tasks.stop-owned");
      yield* threads.stopDelegatedTasks({
        threadId,
        commandId: fanout.commandId,
        ownedTaskIds: fanout.request.taskIds,
        rootStop: fanout.request.rootStop,
      });
    }
    assert.deepEqual((yield* threadState(originalGrandchild)).runs, ["interrupted"]);
    assert.deepEqual((yield* threadState(grandchild)).runs, ["starting"]);
    assert.equal(
      (yield* orchestrator.getThreadProjection(child)).runs[0]?.activeAttemptId,
      manualId,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["queued predecessor wake", "live predecessor turn"] as const)(
  "an accepted in-place SEND Stop preserves its %s",
  (scenario) => {
    const unused = () => Effect.die("This fixture only opens the synthetic session.");
    const fixtureAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      ...adapter,
      openSession: (input) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          return {
            driver: adapter.driver,
            instanceId,
            providerSessionId: input.providerSessionId,
            providerSession: {
              id: input.providerSessionId,
              driver: adapter.driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd: input.runtimePolicy.cwd ?? process.cwd(),
              model: modelSelection.model,
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.never,
            ensureThread: unused,
            resumeThread: unused,
            startTurn: unused,
            steerTurn: unused,
            interruptTurn: unused,
            respondToRuntimeRequest: unused,
            readThreadSnapshot: unused,
            rollbackThread: unused,
            forkThread: unused,
          };
        }),
    };
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:owned-stop-in-place");
      yield* createWatchingThread(threadId, 34);
      yield* send(threadId, "predecessor", "start_immediately");
      const now = yield* DateTime.now;
      const before = yield* orchestrator.getThreadProjection(threadId);
      const run = before.runs[0]!;
      const predecessor = before.attempts[0]!;
      let wakeRunId: RunId | undefined;
      if (scenario === "queued predecessor wake") {
        const childId = yield* delegate(threadId, "predecessor task");
        const childRun = (yield* orchestrator.getThreadProjection(childId)).runs[0]!;
        yield* projections.apply({
          id: EventId.make("event:predecessor-task-completed"),
          type: "run.updated",
          threadId: childId,
          occurredAt: now,
          payload: { ...childRun, status: "completed", completedAt: now },
        });
        yield* orchestrator.recoverDelegatedTask(childId, { sourceRunId: childRun.id });
        const parent = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const delivery = parent.delegatedCompletion!.delivery!;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:predecessor-wake"),
          threadId,
          messageId: delivery.messageId,
          text: "Original delegated task completed",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
          delegatedCompletion: {
            parentRunId: run.id,
            generation: delivery.generation,
            taskIds: delivery.taskIds,
          },
        });
        const wake = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
        assert.equal(wake.status, "queued");
        wakeRunId = wake.id;
      } else {
        const providerThread = before.providerThreads.find(
          ({ id }) => id === run.providerThreadId,
        )!;
        const providerSessionId = ProviderSessionId.make("session:in-place-predecessor");
        yield* sessions.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
          revalidateStartAdmission: Effect.void,
        });
        assert.isTrue(Option.isSome(yield* sessions.get(providerSessionId)));
        yield* projections.apply({
          id: EventId.make("event:live-predecessor-session"),
          type: "provider-thread.updated",
          threadId,
          occurredAt: now,
          payload: { ...providerThread, providerSessionId },
        });
        yield* projections.apply({
          id: EventId.make("event:live-predecessor-turn"),
          type: "provider-turn.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: ProviderTurnId.make("turn:in-place-predecessor"),
            providerThreadId: providerThread.id,
            nodeId: predecessor.rootNodeId,
            runAttemptId: predecessor.id,
            ordinal: 1,
            nativeTurnRef: null,
            status: "running",
            startedAt: now,
            completedAt: null,
          },
        });
      }
      const attempt = {
        ...predecessor,
        id: RunAttemptId.make("attempt:in-place-linked-send"),
        rootNodeId: NodeId.make("node:in-place-linked-send"),
        reason: "steering_restart" as const,
        attemptOrdinal: predecessor.attemptOrdinal + 1,
      };
      yield* projections.apply({
        id: EventId.make("event:in-place-linked-attempt"),
        type: "run-attempt.created",
        threadId,
        occurredAt: now,
        payload: attempt,
      });
      yield* projections.apply({
        id: EventId.make("event:in-place-linked-node"),
        type: "node.updated",
        threadId,
        occurredAt: now,
        payload: { ...before.nodes[0]!, id: attempt.rootNodeId, rootNodeId: attempt.rootNodeId },
      });
      const current = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      yield* projections.apply({
        id: EventId.make("event:in-place-linked-run"),
        type: "run.updated",
        threadId,
        occurredAt: now,
        payload: { ...current, activeAttemptId: attempt.id, rootNodeId: attempt.rootNodeId },
      });
      if (wakeRunId === undefined) {
        const at = DateTime.formatIso(now);
        yield* sql`INSERT INTO jones_thread_result_dependencies
          (dependency_id,waiter_thread_id,waiter_run_id,target_thread_id,target_label,
           operation_id,state,observation_json,changed_sequence,created_at,updated_at)
          VALUES ('owner-wait',${threadId},${run.id},'receiver','Receiver',
           'owner-operation','awaiting','{}',0,${at},${at})`;
        yield* outbox.enqueue([
          {
            id: "effect:fixture:captured-prestart-restart",
            commandId: CommandId.make("command:fixture:captured-prestart-restart"),
            threadId,
            request: {
              type: "provider-turn.restart",
              providerSessionId: ProviderSessionId.make("session:in-place-predecessor"),
              providerThreadId: predecessor.providerThreadId,
              providerTurnId: ProviderTurnId.make("turn:in-place-predecessor"),
              interruptedAttemptId: predecessor.id,
              runId: run.id,
            },
          },
        ]);
      }
      const commandId = CommandId.make("command:stop-in-place-linked-send");
      yield* orchestrator.dispatch({ type: "thread.stop", commandId, threadId }).pipe(
        Effect.provideService(ScopedTaskStop, {
          kind: "linked",
          originalRunId: run.id,
          verify: () => Effect.succeed({ startAttemptId: attempt.id }),
        }),
      );
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.runs[0]?.status, "interrupted");
      if (wakeRunId !== undefined)
        assert.equal(after.runs.find(({ id }) => id === wakeRunId)?.status, "queued");
      assert.isFalse(
        (yield* outbox.listByThreadId(threadId)).some(
          (effect) =>
            effect.commandId === commandId &&
            effect.request.type === "provider-turn.interrupt-owned",
        ),
      );
      assert.isTrue(yield* makeTaskStopStore(sql).confirmed(threadId, commandId));
      if (wakeRunId === undefined) {
        assert.deepEqual(
          yield* sql`SELECT state FROM jones_thread_result_dependencies
          WHERE dependency_id = 'owner-wait'`,
          [{ state: "awaiting" }],
        );
        const pending = yield* outbox.listByThreadId(threadId);
        assert.isTrue(
          pending.some(
            (effect) =>
              effect.request.type === "provider-turn.start" &&
              effect.request.runId === run.id &&
              effect.status === "pending",
          ),
        );
        assert.equal(
          pending.find(({ id }) => id === "effect:fixture:captured-prestart-restart")?.status,
          "cancelled",
        );
        const publicStop = CommandId.make("command:public-stop-retained-predecessor");
        const command = { type: "thread.stop", commandId: publicStop, threadId } as const;
        const stopped = yield* orchestrator.dispatch(command);
        const replayed = yield* orchestrator.dispatch(command);
        // The MCP reply identifies its interrupted run from these committed events.
        const markers = stopped.storedEvents.filter(
          ({ event }) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "run_interrupt_request" &&
            event.payload.providerTurnId === ProviderTurnId.make("turn:in-place-predecessor"),
        );
        assert.lengthOf(markers, 1);
        assert.equal(markers[0]?.event.runId, run.id);
        assert.deepEqual(replayed.storedEvents, stopped.storedEvents);
        assert.isTrue(
          (yield* outbox.listByCommandId(publicStop)).some(
            (effect) =>
              effect.request.type === "provider-turn.interrupt" &&
              effect.request.providerTurnId === ProviderTurnId.make("turn:in-place-predecessor"),
          ),
        );
      }
    }).pipe(Effect.provide(makeLayerTest(fixtureAdapter)));
  },
);

it.effect.each(["linked root", "local descendant", "nested descendant"] as const)(
  "task Stop retains an accepted failover after event pruning on a %s",
  (scenario) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const root = ThreadId.make("thread:owned-stop-pruned-failover");
      yield* createWatchingThread(root, 39);
      yield* send(root, "original", "start_immediately");
      const threadId = scenario === "linked root" ? root : yield* delegate(root, "failover child");
      const [source] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      assert.ok(source);
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:owned-stop:failover-source"),
        threadId,
        type: "run.updated",
        occurredAt: now,
        payload: { ...source, status: "failed", completedAt: now },
      });
      yield* send(threadId, "continuation", "start_immediately");
      const [, continuation] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      assert.ok(continuation);
      const continueCommand = `send:${threadId}:continuation`;
      yield* sql`INSERT INTO jones_codex_failover_steps
      (switch_command_id, thread_id, chain_root_run_id, origin_run_id, origin_provider_turn_id,
        source_instance_id, source_failure, target_instance_id, saved_selection_json,
        continuation_selection_json, continue_command_id, continue_message_id, status, created_at, updated_at)
      VALUES ('fixture:failover-switch', ${threadId}, ${source.id}, ${source.id}, 'fixture:provider-turn',
        ${instanceId}, 'usage_limit', ${instanceId}, '{}', '{}', ${continueCommand},
        ${continuation.userMessageId}, 'continued', ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)})`;
      const pruned =
        yield* sql`DELETE FROM orchestration_events WHERE command_id = ${continueCommand}
      AND event_type IN ('run.created', 'message.updated') RETURNING event_type`;
      assert.lengthOf(pruned, 2);
      assert.deepEqual(yield* readStopFailoverContinuations(sql, threadId), [
        { originRunId: source.id, runId: continuation.id },
      ]);
      if (scenario !== "linked root") {
        const grandchild =
          scenario === "nested descendant"
            ? yield* delegate(threadId, "grandchild of failover run")
            : undefined;
        const reserve = Effect.fnUntraced(function* (parentId: ThreadId, description: string) {
          const parent = yield* orchestrator.getThreadProjection(parentId);
          const run = parent.runs.at(-1)!;
          const commandId = CommandId.make(`command:failover-reservation:${description}`);
          yield* orchestrator.dispatch({
            type: "delegated_task.remote.request",
            commandId,
            parentThreadId: parentId,
            parentRunId: run.id,
            parentNodeId: run.rootNodeId!,
            task: description,
            driver: ProviderDriverKind.make("remote"),
            modelSelection,
          });
          const task = (yield* orchestrator.getThreadProjection(parentId)).subagents.find(
            (candidate) => candidate.prompt === description,
          )!;
          return readStopAfterRemoteReservation(sql, parentId, commandId, task.id, run.id);
        });
        const olderReservation = yield* reserve(threadId, "older");
        const grandchildReservation =
          grandchild === undefined ? undefined : yield* reserve(grandchild, "older nested");
        const parent = yield* orchestrator.getThreadProjection(root);
        yield* orchestrator
          .dispatch({
            type: "thread.stop",
            threadId: root,
            commandId: CommandId.make("command:failover-ancestor-stop"),
          })
          .pipe(
            Effect.provideService(ScopedTaskStop, {
              kind: "linked",
              originalRunId: parent.runs[0]!.id,
              verify: () => Effect.succeed(true),
            }),
          );
        const targetId = grandchild ?? threadId;
        const targetRun = (yield* orchestrator.getThreadProjection(targetId)).runs.at(-1)!;
        const accepted = yield* sql`SELECT 1 WHERE ${scopedTaskStartAllowed(
          sql,
          sql`${targetId}`,
          sql`${targetRun.id}`,
          sql`${targetRun.activeAttemptId}`,
          true,
        )}`;
        assert.isEmpty(accepted);
        assert.deepEqual(yield* olderReservation, [{ stopped: 1 }]);
        if (grandchildReservation !== undefined)
          assert.deepEqual(yield* grandchildReservation, [{ stopped: 1 }]);
        assert.deepEqual(yield* yield* reserve(threadId, "younger"), [{ stopped: 0 }]);
        return;
      }
      yield* orchestrator
        .dispatch({
          type: "thread.stop",
          threadId,
          commandId: CommandId.make("command:owned-stop:pruned-failover"),
        })
        .pipe(
          Effect.provideService(ScopedTaskStop, {
            kind: "linked",
            originalRunId: source.id,
            verify: () => Effect.succeed(true),
          }),
        );
      assert.deepEqual((yield* threadState(threadId)).runs, ["failed", "interrupted"]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("task Stop disarms its pending usage-limit continuation before reset", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:owned-stop-usage-limit");
    yield* createWatchingThread(threadId, 34);
    yield* send(threadId, "original", "start_immediately");
    const before = yield* orchestrator.getThreadProjection(threadId);
    const [run] = before.runs;
    const now = yield* DateTime.now;
    const reset = DateTime.add(now, { minutes: 1 });
    const resetAt = DateTime.formatIso(reset);
    yield* projections.apply({
      id: EventId.make("event:owned-stop-usage-limit-failed"),
      type: "run.updated",
      threadId,
      runId: run!.id,
      occurredAt: now,
      payload: { ...run!, status: "failed", completedAt: now },
    });
    yield* projections.apply({
      id: EventId.make("event:owned-stop-usage-limit-error"),
      type: "turn-item.updated",
      threadId,
      runId: run!.id,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:owned-stop-usage-limit-error"),
        type: "error",
        threadId,
        runId: run!.id,
        nodeId: run!.rootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "failed",
        title: "Usage limit",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        failure: {
          class: "usage_limit",
          message: "Limit reached",
          code: null,
          retryable: null,
          resetAt,
        },
      },
    });
    yield* orchestrator.autoArmLimitRecovery({
      commandId: CommandId.make("command:arm-owned-limit-reset"),
      threadId,
      limitRecovery: { runId: run!.id, resetAt, autoResume: true },
    });
    const armed = (yield* projections.getLimitRecoveryCandidates({
      now: reset,
      autoResume: true,
      snooze: false,
    })).find((row) => row.id === threadId)!;
    const scheduled = limitRecoveryCommand(armed, true, DateTime.toEpochMillis(reset))!;
    assert.equal(scheduled.type, "message.dispatch");
    yield* orchestrator
      .dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:stop-owned-limit-reset"),
        threadId,
      })
      .pipe(
        Effect.provideService(ScopedTaskStop, {
          kind: "linked",
          originalRunId: run!.id,
          verify: () => Effect.succeed(true),
        }),
      );
    yield* TestClock.adjust("1 minute");
    yield* orchestrator.dispatch(scheduled);
    const stopped = yield* orchestrator.getThreadProjection(threadId);
    assert.isFalse(stopped.thread.limitRecovery?.autoResume);
    assert.deepEqual(
      stopped.runs.map(({ id }) => id),
      [run!.id],
    );
  }).pipe(Effect.provide(layerTest)),
);

const waitingRunFixture = (turnStatus: "completed" | "running" = "completed", recordTurn = true) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stale-waiting-stop");
    yield* createWatchingThread(threadId, 30);
    yield* send(threadId, "work", "start_immediately");
    const before = yield* orchestrator.getThreadProjection(threadId);
    const now = yield* DateTime.now;
    const run = { ...before.runs[0]!, status: "waiting" as const, startedAt: now };
    const turn = {
      id: ProviderTurnId.make("turn:stale-waiting-stop"),
      providerThreadId: run.providerThreadId!,
      nodeId: run.rootNodeId!,
      runAttemptId: run.activeAttemptId!,
      nativeTurnRef: null,
      ordinal: 1,
      status: turnStatus,
      startedAt: now,
      completedAt: turnStatus === "completed" ? now : null,
    };
    const attempt = {
      ...before.attempts.find((candidate) => candidate.id === run.activeAttemptId)!,
      providerTurnId: turn.id,
      status: "completed" as const,
      startedAt: now,
      completedAt: now,
    };
    const root = {
      ...before.nodes.find((node) => node.id === run.rootNodeId)!,
      status: "waiting" as const,
      completedAt: null,
      checkpointScopeId: CheckpointScopeId.make("scope:stale-waiting-stop"),
    };
    let sequence = 0;
    const apply = (event: Omit<OrchestrationV2DomainEvent, "id" | "occurredAt" | "threadId">) =>
      projections.apply({
        ...event,
        id: EventId.make(`event:stale-waiting-stop:${sequence++}`),
        threadId,
        occurredAt: now,
      } as OrchestrationV2DomainEvent);
    yield* apply({ type: "run.updated", payload: run });
    yield* apply({ type: "run-attempt.updated", payload: attempt });
    yield* apply({ type: "node.updated", payload: root });
    if (recordTurn) yield* apply({ type: "provider-turn.updated", payload: turn });
    const stop = {
      type: "thread.stop" as const,
      commandId: CommandId.make("stop:stale-waiting"),
      threadId,
    };
    const settle = {
      type: "thread.settle" as const,
      commandId: CommandId.make("settle:stale-waiting"),
      threadId,
    };
    const backgroundSettle = {
      type: "thread.background-work.settle" as const,
      commandId: CommandId.make("background-settle:stale-waiting"),
      threadId,
      providerThreadId: turn.providerThreadId,
      providerTurnId: turn.id,
    };
    return {
      orchestrator,
      threadId,
      run,
      attempt,
      root,
      turn,
      now,
      apply,
      stop,
      settle,
      backgroundSettle,
    };
  });

it.effect.each([
  "persisted terminal",
  "absent session",
  "adapter idle",
  "adapter confirmed",
] as const)("Stop makes stale waiting finalization settleable with %s evidence", (evidence) =>
  Effect.gen(function* () {
    const adapterEvidence = evidence.startsWith("adapter");
    const f = yield* waitingRunFixture(
      evidence === "persisted terminal" ? "completed" : "running",
      !adapterEvidence,
    );
    const accepted = yield* f.orchestrator.dispatch(f.stop);
    const written = [...accepted.storedEvents];
    if (adapterEvidence) {
      // Stop cannot infer an outcome from a missing turn. A later adapter result supplies it.
      assert.equal(
        (yield* f.orchestrator.getThreadProjection(f.threadId)).runs[0]?.status,
        "waiting",
      );
      yield* f.apply({ type: "provider-turn.updated", payload: f.turn });
      const confirmed = yield* f.orchestrator.dispatch({
        ...f.backgroundSettle,
        ...(evidence === "adapter idle" ? { runOnly: true } : {}),
      });
      written.push(...confirmed.storedEvents);
    }
    const after = yield* f.orchestrator.getThreadProjection(f.threadId);
    assert.deepEqual(yield* threadState(f.threadId), { runs: ["interrupted"], watched: [] });
    assert.equal(
      after.attempts.find((attempt) => attempt.id === f.attempt.id)?.status,
      "completed",
    );
    assert.deepEqual(
      after.attempts.find((attempt) => attempt.id === f.attempt.id)?.completedAt,
      f.now,
    );
    assert.equal(
      after.providerTurns.find((turn) => turn.id === f.turn.id)?.status,
      evidence === "persisted terminal" ? "completed" : "interrupted",
    );
    assert.isFalse(written.some(({ event }) => event.type === "run-attempt.updated"));
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    assert.isFalse(
      (yield* outbox.listByThreadId(f.threadId)).some(
        (effect) =>
          effect.request.type === "checkpoint.capture" ||
          effect.request.type === "provider-turn.interrupt",
      ),
    );
    yield* f.orchestrator.dispatch(f.settle);
    assert.isNotNull((yield* f.orchestrator.getThreadProjection(f.threadId)).thread.settledAt);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "an idle adapter settles stale waiting finalization without confirming background work",
  () =>
    Effect.gen(function* () {
      const f = yield* waitingRunFixture("running");
      const itemId = TurnItemId.make("item:waiting-background");
      yield* f.apply({
        type: "turn-item.updated",
        payload: {
          id: itemId,
          threadId: f.threadId,
          runId: f.run.id,
          nodeId: f.root.id,
          providerThreadId: f.turn.providerThreadId,
          providerTurnId: f.turn.id,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: "Background command",
          startedAt: f.now,
          completedAt: null,
          updatedAt: f.now,
          type: "command_execution",
          input: "background work",
        },
      });
      yield* f.orchestrator.dispatch({ ...f.backgroundSettle, runOnly: true });
      const after = yield* f.orchestrator.getThreadProjection(f.threadId);
      assert.equal(after.runs[0]?.status, "interrupted");
      assert.equal(after.turnItems.find((item) => item.id === itemId)?.status, "running");
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["pending", "running"] as const)(
  "Stop preserves waiting finalization with a %s checkpoint capture",
  (status) =>
    Effect.gen(function* () {
      const f = yield* waitingRunFixture();
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const id = `effect:checkpoint.capture:${f.run.id}`;
      yield* outbox.enqueue([
        {
          id,
          commandId: CommandId.make(`command:effect:checkpoint.capture:${f.run.id}`),
          threadId: f.threadId,
          request: {
            type: "checkpoint.capture",
            runId: f.run.id,
            scopeId: f.root.checkpointScopeId,
          },
        },
      ]);
      if (status === "running")
        yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'running' WHERE effect_id = ${id}`;
      const before = yield* outbox.listByThreadId(f.threadId);
      const stopped = yield* f.orchestrator.dispatch(f.stop);
      const confirmed = yield* f.orchestrator.dispatch(f.backgroundSettle);
      assert.deepEqual(yield* threadState(f.threadId), { runs: ["waiting"], watched: [] });
      assert.isFalse(
        [...stopped.storedEvents, ...confirmed.storedEvents].some(
          ({ event }) => event.type === "run-attempt.updated" || event.type === "run.updated",
        ),
      );
      assert.deepEqual(yield* outbox.listByThreadId(f.threadId), before);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(f.orchestrator.dispatch(f.settle))));
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["newer attempt", "live attempt", "missing turn"] as const)(
  "Stop preserves unknown waiting finalization with a %s",
  (condition) =>
    Effect.gen(function* () {
      const f = yield* waitingRunFixture("completed", condition !== "missing turn");
      if (condition === "newer attempt") {
        const id = RunAttemptId.make("attempt:newer-waiting");
        yield* f.apply({
          type: "run-attempt.updated",
          payload: { ...f.attempt, id, attemptOrdinal: f.attempt.attemptOrdinal + 1 },
        });
        yield* f.apply({ type: "run.updated", payload: { ...f.run, activeAttemptId: id } });
      } else if (condition === "live attempt") {
        yield* f.apply({
          type: "run-attempt.updated",
          payload: { ...f.attempt, status: "running", completedAt: null },
        });
      }
      yield* f.orchestrator.dispatch(f.stop);
      if (condition !== "missing turn") yield* f.orchestrator.dispatch(f.backgroundSettle);
      assert.deepEqual(yield* threadState(f.threadId), { runs: ["waiting"], watched: [] });
      assert.isTrue(Exit.isFailure(yield* Effect.exit(f.orchestrator.dispatch(f.settle))));
    }).pipe(Effect.provide(layerTest)),
);

it.effect("Stop of stale waiting finalization cancels only its owned blocking requests", () =>
  Effect.gen(function* () {
    const f = yield* waitingRunFixture();
    const otherRun = {
      ...f.run,
      id: RunId.make("run:other-waiting-request"),
      ordinal: 2,
      status: "completed" as const,
    };
    const otherRoot = {
      ...f.root,
      id: NodeId.make("node:other-waiting-request"),
      runId: otherRun.id,
      status: "completed" as const,
      completedAt: f.now,
    };
    yield* f.apply({ type: "run.created", payload: { ...otherRun, rootNodeId: otherRoot.id } });
    yield* f.apply({ type: "node.updated", payload: otherRoot });
    const request = {
      id: RuntimeRequestId.make("request:waiting-owned"),
      nodeId: f.root.id,
      providerTurnId: f.turn.id,
      nativeRequestRef: null,
      kind: "user_input" as const,
      status: "pending" as const,
      responseCapability: { type: "not_resumable" as const, reason: "Lost runtime" },
      createdAt: f.now,
      resolvedAt: null,
    };
    const messageRequest = {
      ...request,
      id: RuntimeRequestId.make("request:waiting-message"),
      responseCapability: { type: "message" as const },
    };
    const otherRequest = {
      ...request,
      id: RuntimeRequestId.make("request:waiting-other"),
      nodeId: otherRoot.id,
    };
    for (const payload of [request, messageRequest, otherRequest])
      yield* f.apply({ type: "runtime-request.updated", payload });
    yield* f.orchestrator.dispatch(f.stop);
    const after = yield* f.orchestrator.getThreadProjection(f.threadId);
    assert.equal(after.runs.find((run) => run.id === f.run.id)?.status, "interrupted");
    assert.deepEqual(
      after.runtimeRequests.map((item) => [item.id, item.status]).sort(),
      [
        [request.id, "cancelled"],
        [messageRequest.id, "pending"],
        [otherRequest.id, "pending"],
      ].sort(),
    );
    assert.isTrue(Exit.isFailure(yield* Effect.exit(f.orchestrator.dispatch(f.settle))));
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "Stop of stale waiting finalization holds queued user work and Settle still refuses it",
  () =>
    Effect.gen(function* () {
      const f = yield* waitingRunFixture();
      yield* send(f.threadId, "queued user work", "queue_after_active");
      yield* f.orchestrator.dispatch(f.stop);
      assert.deepEqual(yield* threadState(f.threadId), {
        runs: ["interrupted", "queued:held"],
        watched: [],
      });
      assert.isTrue(Exit.isFailure(yield* Effect.exit(f.orchestrator.dispatch(f.settle))));
      assert.isNull((yield* f.orchestrator.getThreadProjection(f.threadId)).thread.settledAt);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  ["idle", "thread.stop"],
  ["idle", "run.interrupt"],
  ["idle", "subagent.stop"],
  ["running", "subagent.stop"],
  ["bound", "subagent.stop"],
  ["correlated", "subagent.stop"],
  ["archived", "thread.stop"],
  ["missing", "thread.stop"],
  ["running", "thread.stop"],
  ["queued", "thread.stop"],
  ["waiting", "thread.stop"],
  ["correlated", "thread.stop"],
  ["provider-active", "thread.stop"],
  ["roster", "thread.stop"],
  ["background", "thread.stop"],
  ["question", "thread.stop"],
  ["restart", "thread.stop"],
] as const)(
  "Stop clears an orphaned follow-up when its child is finished; its own Stop does unless a run is bound (%s via %s)",
  ([childState, type]) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentThreadId = ThreadId.make(`thread:orphan-parent:${childState}`);
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "parent", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "original task");
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const child = yield* orchestrator.getThreadProjection(childThreadId);
      const original = parent.subagents[0]!;
      const originalItem = parent.turnItems.find((item) => item.type === "subagent")!;
      const originalNode = parent.nodes.find((node) => node.id === original.id)!;
      const taskId = NodeId.make(`node:orphan-followup:${childState}`);
      const itemId = TurnItemId.make(`item:orphan-followup:${childState}`);
      const followupChildThreadId =
        childState === "missing" ? ThreadId.make("thread:missing-child") : childThreadId;
      const now = yield* DateTime.now;
      let sequence = 0;
      const apply = (event: Omit<OrchestrationV2DomainEvent, "id">) =>
        projections.apply({
          ...event,
          id: EventId.make(`event:orphan:${childState}:${sequence++}`),
        } as OrchestrationV2DomainEvent);
      yield* apply({
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...original,
          status: "completed",
          result: "Original result",
          completedAt: now,
          completionDelivery: { state: "acknowledged", observedByRunId: null },
        },
      });
      yield* apply({
        type: "context-transfer.created",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...child.contextTransfers[0]!,
          id: ContextTransferId.make(`transfer:original-result:${childState}`),
          type: "subagent_result",
          sourceThreadId: childThreadId,
          targetThreadId: parentThreadId,
          sourcePoint: { threadId: childThreadId, runId: child.runs[0]!.id },
          targetRunId: parent.runs[0]!.id,
        },
      });
      yield* apply({
        type: "node.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...originalNode, status: "completed", completedAt: now },
      });
      yield* apply({
        type: "turn-item.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...originalItem, status: "completed", completedAt: now },
      });
      yield* apply({
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...original,
          id: taskId,
          childThreadId: followupChildThreadId,
          status: "running",
          result: null,
          completedAt: null,
        },
      });
      yield* apply({
        type: "node.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...originalNode, id: taskId, status: "running" },
      });
      assert.equal(originalItem.type, "subagent");
      if (originalItem.type !== "subagent") return;
      yield* apply({
        type: "turn-item.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...originalItem,
          id: itemId,
          nodeId: taskId,
          subagentId: taskId,
          childThreadId: followupChildThreadId,
          status: "running",
        },
      });
      const runAtStart = child.runs[0]!;
      const childRunStatus =
        childState === "running" || childState === "queued" || childState === "waiting"
          ? childState
          : childState === "bound"
            ? "running"
            : "completed";
      yield* apply({
        type: "run.updated",
        threadId: childThreadId,
        occurredAt: now,
        payload: { ...runAtStart, status: "running", delegatedTaskId: taskId },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]?.delegatedTaskId,
        taskId,
      );
      // A terminal write based on the attempt's start snapshot loses a later steer binding.
      yield* apply({
        type: "run.updated",
        threadId: childThreadId,
        occurredAt: now,
        payload: {
          ...runAtStart,
          status: childRunStatus,
          completedAt: childRunStatus === "completed" ? now : null,
          ...(childState === "correlated" || childState === "bound"
            ? { delegatedTaskId: taskId }
            : {}),
        },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]?.delegatedTaskId,
        childState === "correlated" || childState === "bound" ? taskId : undefined,
      );
      if (childState === "provider-active" || childState === "roster") {
        yield* apply({
          type: "provider-thread.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            ...child.providerThreads[0]!,
            status: childState === "provider-active" ? "active" : "idle",
            pendingBackgroundTasks:
              childState === "roster" ? [{ taskId: "background-task", kind: "command" }] : [],
          },
        });
      }
      if (childState === "background") {
        yield* apply({
          type: "turn-item.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            ...originalItem,
            id: TurnItemId.make("item:child-background"),
            threadId: childThreadId,
            runId: runAtStart.id,
            nodeId: runAtStart.rootNodeId,
            type: "command_execution",
            status: "running",
            input: "test background work",
          },
        });
      }
      if (childState === "question") {
        yield* apply({
          type: "runtime-request.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make("request:child-question"),
            nodeId: runAtStart.rootNodeId!,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        });
      }
      if (childState === "restart") {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* outbox.enqueue([
          {
            id: `effect:restart-continuation:${runAtStart.id}`,
            commandId: CommandId.make("command:child-restart"),
            threadId: childThreadId,
            request: { type: "provider-runtime.continue", sourceRunId: runAtStart.id },
          },
        ]);
      }
      yield* apply({
        type: "run.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...parent.runs[0]!, status: "completed", completedAt: now },
      });
      if (type === "run.interrupt") {
        const run = parent.runs[0]!;
        yield* apply({
          type: "provider-turn.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            id: ProviderTurnId.make("provider-turn:orphan-parent"),
            providerThreadId: run.providerThreadId!,
            nodeId: run.rootNodeId!,
            runAttemptId: run.activeAttemptId!,
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        });
        yield* apply({
          type: "run-attempt.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: { ...parent.attempts[0]!, status: "completed", completedAt: now },
        });
        yield* apply({
          type: "node.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            ...parent.nodes.find((node) => node.id === run.rootNodeId)!,
            status: "completed",
            completedAt: now,
          },
        });
      }
      if (childState === "archived") {
        yield* apply({
          type: "thread.archived",
          threadId: childThreadId,
          occurredAt: now,
          payload: { ...child.thread, archivedAt: now },
        });
      }
      const childBeforeStop = yield* orchestrator.getThreadProjection(childThreadId);
      assert.lengthOf(
        ((yield* orchestrator.getThreadShell(parentThreadId))?.pendingBackgroundTasks ?? []).filter(
          (task) => task.kind === "subagent",
        ),
        1,
      );
      const stop = {
        commandId: CommandId.make(`stop-orphan:${childState}`),
        threadId: parentThreadId,
      };
      yield* orchestrator.dispatch(
        type === "run.interrupt"
          ? { ...stop, type, runId: parent.runs.at(-1)!.id, holdQueue: true }
          : type === "subagent.stop"
            ? { ...stop, type, runId: original.runId!, subagentId: taskId }
            : { ...stop, type },
      );
      const after = yield* orchestrator.getThreadProjection(parentThreadId);
      // The Lineage stop of one subagent leaves the parent's watches alone.
      assert.lengthOf(
        (after.thread.pullRequests ?? []).filter((link) => link.watch !== undefined),
        type === "subagent.stop" ? 1 : 0,
      );
      // A task with a bound run, live or ended, keeps its settlement path.
      const expected =
        childState === "bound" || childState === "correlated"
          ? "running"
          : type === "subagent.stop" || childState === "idle" || childState === "archived"
            ? "cancelled"
            : "running";
      assert.equal(after.subagents.find((task) => task.id === taskId)?.status, expected);
      assert.equal(after.nodes.find((node) => node.id === taskId)?.status, expected);
      assert.equal(after.turnItems.find((item) => item.id === itemId)?.status, expected);
      assert.equal(
        after.subagents.find((task) => task.id === taskId)?.completionDelivery?.state,
        type === "subagent.stop" && expected === "running" ? undefined : "disposed",
      );
      assert.equal(
        after.subagents.find((task) => task.id === original.id)?.result,
        "Original result",
      );
      assert.deepEqual(yield* orchestrator.getThreadProjection(childThreadId), childBeforeStop);
      if (expected === "cancelled") {
        assert.lengthOf(
          (
            (yield* orchestrator.getThreadShell(parentThreadId))?.pendingBackgroundTasks ?? []
          ).filter((task) => task.kind === "subagent"),
          0,
        );
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`stop-orphan-again:${childState}`),
          threadId: parentThreadId,
        });
        const repeated = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.equal(repeated.subagents.find((task) => task.id === taskId)?.status, "cancelled");
        assert.deepEqual(repeated.messages, after.messages);
        assert.deepEqual(repeated.contextTransfers, after.contextTransfers);
        if (type === "subagent.stop") {
          // A client that missed the cancel, such as one resumed from an older cache, still
          // shows the task as running. Its Stop gets the ended task back.
          const eventStore = yield* EventStore.EventStoreV2;
          const afterSequence = yield* eventStore.latestSequence({ threadId: parentThreadId });
          yield* orchestrator.dispatch({
            ...stop,
            commandId: CommandId.make(`stop-orphan-stale-client:${childState}`),
            type,
            runId: original.runId!,
            subagentId: taskId,
          });
          const resent = yield* eventStore
            .read({ threadId: parentThreadId, afterSequence })
            .pipe(Stream.runCollect);
          assert.deepEqual(
            resent.flatMap(({ event }) =>
              event.type === "subagent.updated" ? [event.payload.status] : [],
            ),
            ["cancelled"],
          );
        }
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["run.interrupt", "thread.stop", "thread.stop after completion"] as const)(
  "%s commits Stop and drops partial orphan repair when a later child cannot be read",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const parentThreadId = ThreadId.make("thread:unreadable-child-parent");
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "parent", "start_immediately");
      const idleChildThreadId = yield* delegate(parentThreadId, "idle original child");
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const idleChild = yield* orchestrator.getThreadProjection(idleChildThreadId);
      const original = parent.subagents[0]!;
      const orphanId = NodeId.make("node:000-idle-orphan");
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:unreadable-child:idle-run"),
        type: "run.updated",
        threadId: idleChildThreadId,
        occurredAt: now,
        payload: { ...idleChild.runs[0]!, status: "completed", completedAt: now },
      });
      yield* projections.apply({
        id: EventId.make("event:unreadable-child:orphan"),
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...original,
          id: orphanId,
          status: "running",
          startedAt: DateTime.subtract(now, { seconds: 1 }),
          completedAt: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:unreadable-child:orphan-node"),
        type: "node.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...parent.nodes.find((node) => node.id === original.id)!, id: orphanId },
      });
      const childThreadId = yield* delegate(parentThreadId, "unreadable child");
      yield* send(parentThreadId, "queued follow-up", "queue_after_active");
      const run = parent.runs[0]!;
      if (type === "thread.stop after completion")
        yield* projections.apply({
          id: EventId.make("event:unreadable-child:parent-completed"),
          type: "run.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: { ...run, status: "completed", completedAt: now },
        });
      yield* sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = '{"obsolete":true}'
        WHERE thread_id = ${childThreadId}
      `;
      const command = {
        commandId: CommandId.make("stop:unreadable-child"),
        threadId: parentThreadId,
      };
      const stop =
        type === "run.interrupt"
          ? { ...command, type, runId: run.id, holdQueue: true }
          : { ...command, type: "thread.stop" as const };
      const accepted = yield* orchestrator.dispatch(stop);
      assert.notEqual(accepted.replayed, true);
      const replay = yield* orchestrator.dispatch(stop);
      assert.isTrue(replay.replayed);
      assert.deepEqual(replay.storedEvents, accepted.storedEvents);
      assert.deepEqual(yield* threadState(parentThreadId), {
        runs: [
          type === "thread.stop after completion" ? "completed" : "interrupted",
          "queued:held",
        ],
        watched: [],
      });
      const after = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(after.subagents.find((task) => task.id === orphanId)?.status, "running");
      assert.equal(after.nodes.find((node) => node.id === orphanId)?.status, "running");
      assert.isTrue(
        after.turnItems.some(
          (item) => item.type === "run_interrupt_request" && item.runId === run.id,
        ),
      );
      assert.isFalse(
        accepted.storedEvents.some(
          ({ event }) =>
            (event.type === "subagent.updated" || event.type === "node.updated") &&
            event.payload.id === orphanId &&
            event.payload.status === "cancelled",
        ),
      );
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      assert.include(
        (yield* outbox.listByCommandId(command.commandId)).map((effect) => effect.request.type),
        "delegated-tasks.stop",
      );
      assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(parentThreadId, 2))));
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["run.interrupt", "thread.stop"] as const)(
  "%s Stop ends watches, holds queues, and stops the delegated tasks under the thread",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const parentThreadId = ThreadId.make("thread:stop-parent");
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "first", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "child task");
      assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(childThreadId, 2))));
      const grandchildThreadId = yield* delegate(childThreadId, "grandchild task");
      yield* send(childThreadId, "child follow-up", "queue_after_active");

      const now = yield* DateTime.now;
      const firstRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      yield* projections.apply({
        id: EventId.make("event:stop-parent:first-run-completed"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: firstRun.id,
        occurredAt: now,
        payload: { ...firstRun, status: "completed", completedAt: now },
      });
      yield* send(parentThreadId, "second", "start_immediately");
      const secondRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;

      const stopCommandId = CommandId.make("stop-parent");
      yield* orchestrator.dispatch(
        type === "thread.stop"
          ? { type, commandId: stopCommandId, threadId: parentThreadId }
          : {
              type,
              commandId: stopCommandId,
              threadId: parentThreadId,
              runId: secondRun.id,
              holdQueue: true,
            },
      );

      assert.deepEqual(yield* threadState(parentThreadId), {
        runs: ["completed", "interrupted"],
        watched: [],
      });
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(parent.subagents[0]?.completionDelivery?.state, "disposed");
      const effects = yield* sql<{ readonly effect_type: string }>`
      SELECT effect_type FROM orchestration_v2_effect_outbox WHERE command_id = ${stopCommandId}
    `;
      assert.include(
        effects.map((row) => row.effect_type),
        "delegated-tasks.stop",
      );

      yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId: stopCommandId });
      assert.deepEqual(yield* threadState(childThreadId), {
        runs: ["interrupted", "queued:held"],
        watched: [],
      });
      assert.deepEqual((yield* threadState(grandchildThreadId)).runs, ["interrupted"]);

      yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId: stopCommandId });
      assert.deepEqual((yield* threadState(childThreadId)).runs, ["interrupted", "queued:held"]);
      // The walk stops each level itself, so the child stops it sends queue no walk of their own.
      const walks = yield* sql<{ readonly command_id: string }>`
      SELECT command_id FROM orchestration_v2_effect_outbox
      WHERE effect_type = 'delegated-tasks.stop'
    `;
      assert.deepEqual(
        walks.map((row) => row.command_id),
        [stopCommandId],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("replaying accepted Stop skips a grandchild born after that Stop", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const parentId = ThreadId.make("thread:stop-resumed-child-delegation");
    yield* createWatchingThread(parentId, 29);
    yield* send(parentId, "parent input", "start_immediately");
    const childId = yield* delegate(parentId, "first child");
    const earlierId = yield* delegate(childId, "earlier grandchild");
    const commandId = CommandId.make("stop-resumed-child-delegation");
    yield* orchestrator.dispatch({ type: "thread.stop", commandId, threadId: parentId });
    const retry = threads.stopDelegatedTasks({ threadId: parentId, commandId, acceptedStop: true });
    yield* retry;
    assert.deepEqual((yield* threadState(childId)).runs, ["interrupted"]);
    assert.deepEqual((yield* threadState(earlierId)).runs, ["interrupted"]);

    yield* send(childId, "resume work", "start_immediately");
    const laterId = yield* delegate(childId, "later grandchild");
    yield* retry;
    assert.deepEqual((yield* threadState(childId)).runs, ["interrupted", "starting"]);
    assert.deepEqual((yield* threadState(laterId)).runs, ["starting"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("replaying task cancellation leaves a later grandchild running", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const parentId = ThreadId.make("thread:cancel-resumed-child-delegation");
    yield* createWatchingThread(parentId, 29);
    yield* send(parentId, "parent input", "start_immediately");
    const childId = yield* delegate(parentId, "first child");
    const earlierId = yield* delegate(childId, "earlier grandchild");
    const parent = yield* orchestrator.getThreadProjection(parentId);
    const taskId = parent.subagents.find((task) => task.childThreadId === childId)!.id;
    const command = {
      type: "thread.stop" as const,
      commandId: CommandId.make("cancel-resumed-child-delegation"),
      threadId: childId,
      stopDelegatedTasks: false,
    };
    const cancel = threads.cancelDelegatedTask({
      parentThreadId: parentId,
      taskId,
      command,
      stopDescendants: (remoteDispatch) =>
        threads.stopDelegatedTasks({
          threadId: childId,
          commandId: command.commandId,
          remoteDispatch,
        }),
    });
    yield* cancel;
    assert.deepEqual((yield* threadState(childId)).runs, ["interrupted"]);
    assert.deepEqual((yield* threadState(earlierId)).runs, ["interrupted"]);

    yield* send(childId, "resume work", "start_immediately");
    const laterId = yield* delegate(childId, "later grandchild");
    yield* cancel;
    assert.deepEqual((yield* threadState(childId)).runs, ["interrupted", "starting"]);
    assert.deepEqual((yield* threadState(laterId)).runs, ["starting"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "stopDelegatedTasks skips idle completed children while still stopping active follow-ups and grandchildren",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parentThreadId = ThreadId.make("thread:stop-skip-idle-parent");
      yield* createWatchingThread(parentThreadId, 30);
      yield* send(parentThreadId, "parent", "start_immediately");
      const idleChildId = yield* delegate(parentThreadId, "idle completed child");
      const intermediateChildId = yield* delegate(
        parentThreadId,
        "completed child with active grandchild",
      );
      const activeGrandchildId = yield* delegate(intermediateChildId, "running grandchild");
      const followupChildId = yield* delegate(parentThreadId, "completed child with follow-up");

      const now = yield* DateTime.now;
      const completeThreadRun = (threadId: ThreadId, eventPrefix: string) =>
        Effect.gen(function* () {
          const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
          yield* projections.apply({
            id: EventId.make(`event:${eventPrefix}:run-completed`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          });
        });

      yield* completeThreadRun(idleChildId, "stop-skip-idle:leaf");
      yield* completeThreadRun(intermediateChildId, "stop-skip-idle:intermediate");
      yield* completeThreadRun(followupChildId, "stop-skip-idle:followup");

      const parentSubagents = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
      for (const task of parentSubagents) {
        yield* projections.apply({
          id: EventId.make(`event:stop-skip-idle:task:${task.id}`),
          type: "subagent.updated",
          threadId: parentThreadId,
          runId: task.runId!,
          nodeId: task.id,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            ...task,
            status: "completed",
            result: "done",
            completedAt: now,
            completionDelivery: { state: "acknowledged", observedByRunId: null },
          },
        });
      }

      // Mark the intermediate child's task for its grandchild completed too, while leaving the
      // grandchild's own run active, so recursion must still inspect descendants.
      const intermediateBefore = yield* orchestrator.getThreadProjection(intermediateChildId);
      const intermediateTask = intermediateBefore.subagents[0]!;
      const intermediateTaskItem = intermediateBefore.turnItems.find(
        (item) => item.type === "subagent" && item.subagentId === intermediateTask.id,
      )!;
      yield* projections.apply({
        id: EventId.make("event:stop-skip-idle:grandchild-task"),
        type: "subagent.updated",
        threadId: intermediateChildId,
        runId: intermediateTask.runId!,
        nodeId: intermediateTask.id,
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: {
          ...intermediateTask,
          status: "completed",
          result: "done",
          completedAt: now,
          completionDelivery: { state: "acknowledged", observedByRunId: null },
        },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-skip-idle:grandchild-task-item"),
        type: "turn-item.updated",
        threadId: intermediateChildId,
        runId: intermediateTask.runId!,
        nodeId: intermediateTask.id,
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: { ...intermediateTaskItem, status: "completed", completedAt: now, updatedAt: now },
      });

      // Start a new follow-up turn directly on the third child after its original task completed.
      yield* send(followupChildId, "follow-up work", "start_immediately");

      yield* threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("stop-skip-idle"),
      });

      const idleProjection = yield* orchestrator.getThreadProjection(idleChildId);
      assert.isEmpty(
        idleProjection.turnItems.filter((item) => item.type === "run_interrupt_request"),
      );
      assert.isFalse((yield* projections.getThreadShell(idleChildId))?.latestRunStopRequested);

      const intermediateProjection = yield* orchestrator.getThreadProjection(intermediateChildId);
      assert.isEmpty(
        intermediateProjection.turnItems.filter((item) => item.type === "run_interrupt_request"),
      );
      assert.deepEqual((yield* threadState(activeGrandchildId)).runs, ["interrupted"]);
      assert.deepEqual((yield* threadState(followupChildId)).runs, ["completed", "interrupted"]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a repeated Stop that changes nothing still stops the delegated tasks", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:stop-again");
    yield* createWatchingThread(parentThreadId, 1);
    yield* send(parentThreadId, "first", "start_immediately");
    yield* delegate(parentThreadId, "stop-again child");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
    yield* projections.apply({
      id: EventId.make("event:stop-again:run-completed"),
      type: "run.updated",
      threadId: parentThreadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "completed", completedAt: now },
    });
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-again:first"),
      threadId: parentThreadId,
    });

    // The first Stop already disposed the delivery and ended the watch, so this one writes no
    // events, like Stop on a thread an older server stopped without stopping its children.
    const again = yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-again:second"),
      threadId: parentThreadId,
    });
    assert.lengthOf(again.storedEvents, 0);
    const walks = yield* sql<{ readonly command_id: string }>`
      SELECT command_id FROM orchestration_v2_effect_outbox
      WHERE effect_type = 'delegated-tasks.stop'
    `;
    assert.deepEqual(
      walks.map((row) => row.command_id),
      ["stop-again:first", "stop-again:second"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["thread.stop", "run.interrupt"] as const)(
  "%s cancels buffered wakes and preserves durable queued messages",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make(`thread:stop-buffered:${type}`);
      yield* createWatchingThread(threadId, 5);
      yield* send(threadId, "active", "start_immediately");
      yield* send(threadId, "user follow-up", "queue_after_active");
      for (const creationSource of ["provider", "server"] as const) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`notification:${type}:${creationSource}`),
          threadId,
          messageId: MessageId.make(`notification:${type}:${creationSource}`),
          text: "Background activity updated",
          attachments: [],
          createdBy: "agent",
          creationSource,
          notification: {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: "Background activity updated",
          },
          dispatchMode: { type: "queue_after_active" },
        });
      }
      const before = yield* orchestrator.getThreadProjection(threadId);
      const buffered = before.runs.find((run) =>
        before.messages.some(
          (message) => message.id === run.userMessageId && message.creationSource === "provider",
        ),
      )!;
      const stop = { commandId: CommandId.make(`stop:${type}`), threadId };
      yield* orchestrator.dispatch(
        type === "run.interrupt"
          ? { ...stop, type, runId: before.runs[0]!.id, holdQueue: true }
          : { ...stop, type },
      );
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(stopped.runs.find((run) => run.id === buffered.id)?.status, "cancelled");
      assert.equal(
        stopped.attempts.find((attempt) => attempt.runId === buffered.id)?.status,
        "cancelled",
      );
      assert.equal(
        stopped.nodes.find((node) => node.id === buffered.rootNodeId)?.status,
        "cancelled",
      );
      assert.deepEqual(
        stopped.runs.filter((run) => run.status === "queued").map((run) => run.queueHeld),
        [true, true],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("only explicit resume releases Stop-held work after user and agent messages", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-release");
    const agentSend = (text: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`agent-send:${text}`),
        threadId,
        messageId: MessageId.make(`message:${threadId}:${text}`),
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      });
    yield* createWatchingThread(threadId, 6);
    yield* send(threadId, "active", "start_immediately");
    yield* send(threadId, "queued before the stop", "queue_after_active");
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-release"),
      threadId,
    });
    assert.deepEqual((yield* threadState(threadId)).runs, ["interrupted", "queued:held"]);

    // An agent's message starts on the idle thread, but the hold is the user's.
    yield* agentSend("agent nudge");
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued:held",
      "starting",
    ]);
    const nudge = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:stop-release:nudge-completed"),
      type: "run.updated",
      threadId,
      runId: nudge.id,
      occurredAt: now,
      payload: { ...nudge, status: "completed", completedAt: now },
    });

    // A scheduled task the user created is not the user coming back.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("scheduled-send"),
      threadId,
      messageId: MessageId.make(`message:${threadId}:scheduled`),
      text: "Nightly check",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
      scheduledTaskId: ScheduledTaskId.make("scheduled:nightly"),
    });
    const scheduled = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued:held",
      "completed",
      "starting",
    ]);
    yield* projections.apply({
      id: EventId.make("event:stop-release:scheduled-completed"),
      type: "run.updated",
      threadId,
      runId: scheduled.id,
      occurredAt: now,
      payload: { ...scheduled, status: "completed", completedAt: now },
    });

    // New work has its own queue cohort; the old Stop hold requires explicit resume.
    yield* send(threadId, "back", "start_immediately");
    yield* agentSend("task finished");
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued:held",
      "completed",
      "completed",
      "starting",
      "queued",
    ]);
    yield* orchestrator.dispatch({
      type: "queue.resume",
      commandId: CommandId.make("explicit-resume-after-return"),
      threadId,
    });
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued",
      "completed",
      "completed",
      "starting",
      "queued",
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "an agent's auto send queues behind a run that is still stopping instead of steering it",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const threadId = ThreadId.make("thread:stop-mcp-send");
      yield* createWatchingThread(threadId, 6);
      yield* send(threadId, "active", "start_immediately");
      const initial = yield* orchestrator.getThreadProjection(threadId);
      const run = initial.runs[0]!;
      const providerSessionId = ProviderSessionId.make("session:stop-mcp-send");
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:stop-mcp-send:session"),
        type: "provider-session.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-mcp-send:provider-thread"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: { ...initial.providerThreads[0]!, providerSessionId },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-mcp-send:running"),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "running", startedAt: now },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-mcp-send:turn"),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make("provider-turn:stop-mcp-send"),
          providerThreadId: run.providerThreadId!,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId!,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      yield* send(threadId, "queued before the stop", "queue_after_active");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-mcp-send"),
        threadId,
      });
      assert.deepEqual((yield* threadState(threadId)).runs, ["running", "queued:held"]);

      const result = yield* threads.sendToThread({
        projectId: ProjectId.make("project:thread-stop"),
        commandId: CommandId.make("command:stop-mcp-send"),
        threadId,
        messageId: MessageId.make("message:stop-mcp-send"),
        text: "Follow up after Stop",
        attachments: [],
        mode: "auto",
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(result.delivery, "queued");
      assert.deepEqual((yield* threadState(threadId)).runs, [
        "running",
        "queued:held",
        "queued:held",
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "thread.stop ends an idle thread's watches and accepts a thread with nothing to stop",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:stop-idle");
      yield* createWatchingThread(threadId, 3);

      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-idle"),
        threadId,
      });
      assert.deepEqual(yield* threadState(threadId), { runs: [], watched: [] });

      const again = yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-idle-again"),
        threadId,
      });
      assert.lengthOf(again.storedEvents, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "a completed watch records whether it ended through Stop (%s)",
  (stopped) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make(`thread:watch-completion:${stopped}`);
      yield* createWatchingThread(threadId, 7);
      yield* send(threadId, "watch", "start_immediately");
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const completedRun = {
        ...run,
        providerThreadId: run.providerThreadId ?? ProviderThreadId.make("provider-thread:watch"),
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
      };
      yield* projections.apply({
        id: EventId.make("event:watch-completed"),
        type: "run.updated",
        threadId,
        occurredAt: now,
        payload: completedRun,
      });
      assert.isFalse((yield* projections.getThreadShell(threadId))?.latestRunStopRequested);

      yield* orchestrator.dispatch(
        stopped
          ? { type: "thread.stop", commandId: CommandId.make("stop-watch"), threadId }
          : {
              type: "thread.pull-request.watch",
              commandId: CommandId.make("finish-watch"),
              threadId,
              ...pullRequest(7),
              watching: false,
            },
      );
      const shell = yield* projections.getThreadShell(threadId);
      const snapshot = (yield* projections.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      const memoryShell = ProjectionStore.threadShellFromProjection(
        yield* orchestrator.getThreadProjection(threadId),
      );
      for (const result of [shell, snapshot, memoryShell]) {
        assert.equal(result?.status, "completed");
        assert.isEmpty(result?.pendingBackgroundTasks ?? []);
        assert.equal(result?.latestRunStopRequested, stopped);
      }

      yield* send(threadId, "next", "start_immediately");
      assert.isFalse((yield* projections.getThreadShell(threadId))?.latestRunStopRequested);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a run Stop reached cannot delegate or start a watch, even after it ends", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-barrier");
    yield* createWatchingThread(threadId, 4);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const run = { ...(yield* orchestrator.getThreadProjection(threadId)).runs[0]!, startedAt: now };
    yield* projections.apply({
      id: EventId.make("event:stop-barrier:running"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running" },
    });
    yield* send(threadId, "queued", "queue_after_active");
    const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make("cancel-queued"),
      threadId,
      runId: queued.id,
    });
    yield* projections.apply({
      id: EventId.make("event:stop-barrier:interrupt-request"),
      type: "turn-item.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("turn-item:stop-barrier:interrupt-request"),
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId!,
        providerThreadId: run.providerThreadId!,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1_000,
        status: "completed",
        title: "Interrupt requested",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "run_interrupt_request",
        message: "Stop",
      },
    });

    assert.isTrue(Exit.isFailure(yield* Effect.exit(delegate(threadId, "late task"))));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(threadId, 5))));

    yield* projections.apply({
      id: EventId.make("event:stop-barrier:interrupted"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "interrupted", completedAt: now },
    });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(threadId, 5))));
    assert.deepEqual(yield* threadState(threadId), {
      runs: ["interrupted", "cancelled"],
      watched: [4],
    });

    for (const watching of [false, true]) {
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`manual-watch:${watching}`),
        threadId,
        ...pullRequest(4),
        watching,
      });
    }
    assert.deepEqual((yield* threadState(threadId)).watched, [4]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("thread.stop keeps a restart continuation of the stopped run from starting", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:stop-restart");
    yield* createWatchingThread(threadId, 8);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* projections.apply({
      id: EventId.make("event:stop-restart:cancelled"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "cancelled", startedAt: null, completedAt: now },
    });
    const at = DateTime.formatIso(now);
    yield* sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        attempt_count, available_at, created_at, updated_at
      ) VALUES (
        ${`effect:restart-continuation:${run.id}`}, 'command:restart', ${threadId},
        'provider-runtime.continue',
        ${encodeEffectRequest({ type: "provider-runtime.continue", sourceRunId: run.id })},
        'pending', 0, ${at}, ${at}, ${at}
      )
    `;

    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-restart"),
      threadId,
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("restart-continuation"),
      threadId,
      messageId: MessageId.make("message:restart-continuation"),
      text: "Continue.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
      restartContinuationOfRunId: run.id,
    });
    assert.deepEqual(yield* threadState(threadId), { runs: ["cancelled"], watched: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["thread.stop", "run.interrupt"] as const)(
  "a successful %s blocks a newer restart continuation when completion timestamps tie",
  (stopType) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:stop-resumed-queue");
      yield* createWatchingThread(threadId, 12);
      yield* send(threadId, "first", "start_immediately");
      yield* send(threadId, "queued", "queue_after_active");
      const now = yield* DateTime.now;
      const [first, queued] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      assert.isDefined(first);
      assert.isDefined(queued);
      for (const run of [first!, queued!]) {
        yield* projections.apply({
          id: EventId.make(`event:stop-resumed-queue:hold:${run.id}`),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload:
            run.id === first!.id
              ? { ...run, status: "completed", completedAt: now }
              : { ...run, queueHeld: true },
        });
      }
      yield* send(threadId, "restart source", "start_immediately");
      const source = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      yield* projections.apply({
        id: EventId.make("event:stop-resumed-queue:restart-cancelled"),
        type: "run.updated",
        threadId,
        runId: source.id,
        occurredAt: now,
        payload: { ...source, status: "cancelled", startedAt: now, completedAt: now },
      });
      const at = DateTime.formatIso(now);
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status,
          attempt_count, available_at, created_at, updated_at
        ) VALUES (
          ${`effect:restart-continuation:${source.id}`}, 'command:restart', ${threadId},
          'provider-runtime.continue',
          ${encodeEffectRequest({ type: "provider-runtime.continue", sourceRunId: source.id })},
          'pending', 0, ${at}, ${at}, ${at}
        )
      `;
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-older-queue"),
        threadId,
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.id === queued!.id,
        )?.status,
        "starting",
      );
      yield* orchestrator.dispatch(
        stopType === "thread.stop"
          ? { type: "thread.stop", commandId: CommandId.make("stop-resumed-queue"), threadId }
          : {
              type: "run.interrupt",
              commandId: CommandId.make("stop-resumed-queue"),
              threadId,
              runId: queued!.id,
              holdQueue: true,
            },
      );
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      const interrupted = stopped.runs.find((run) => run.id === queued!.id)!;
      assert.equal(interrupted.status, "interrupted");
      assert.equal(DateTime.toEpochMillis(interrupted.completedAt!), DateTime.toEpochMillis(now));
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("restart-after-stop"),
        threadId,
        messageId: MessageId.make("message:restart-after-stop"),
        text: "Continue.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
        restartContinuationOfRunId: source.id,
      });
      assert.deepEqual(yield* threadState(threadId), {
        runs: ["completed", "cancelled", "interrupted"],
        watched: [],
      });
    }).pipe(Effect.provide(layerTest.pipe(Layer.provideMerge(TestClock.layer())))),
);

it.effect.each([
  { ending: "cancelled", question: "resolved" },
  { ending: "interrupted", question: "resolved" },
  { ending: "completed", question: "pending" },
  { ending: "failed", question: "pending" },
] as const)(
  "a $ending delegated task leaves its async question $question",
  ({ ending, question }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentThreadId = ThreadId.make(`thread:stop-question-parent:${ending}`);
      yield* createWatchingThread(parentThreadId, 20);
      yield* send(parentThreadId, "first", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, `question task ${ending}`);
      const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      assert.equal(
        (yield* orchestrator.getThreadProjection(childThreadId)).nodes.find(
          (node) => node.id === childRun.rootNodeId,
        )?.runId,
        childRun.id,
      );
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:stop-question:request"),
        type: "runtime-request.updated",
        threadId: childThreadId,
        runId: childRun.id,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("request:stop-question"),
          nodeId: childRun.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      });
      const request = Effect.map(
        orchestrator.getThreadProjection(childThreadId),
        (projection) => projection.runtimeRequests[0],
      );

      yield* orchestrator.recoverDelegatedTask(childThreadId, { sourceRunId: childRun.id });
      assert.equal((yield* request)?.status, "pending");
      if (ending === "interrupted") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-question-child"),
          threadId: childThreadId,
        });
      } else {
        yield* projections.apply({
          id: EventId.make(`event:stop-question:${ending}`),
          type: "run.updated",
          threadId: childThreadId,
          runId: childRun.id,
          occurredAt: now,
          payload: { ...childRun, status: ending, startedAt: now, completedAt: now },
        });
      }
      yield* orchestrator.recoverDelegatedTask(childThreadId, { sourceRunId: childRun.id });
      const resolved = yield* request;
      assert.equal(resolved?.status, question);
      assert.equal(resolved?.decision, question === "resolved" ? "cancel" : undefined);
      const sql = yield* SqlClient.SqlClient;
      const store = makeCancellationStore(sql, makeJonesTablePresence(sql));
      const requestId = RuntimeRequestId.make("request:stop-question");
      assert.deepEqual(
        (yield* store.read([requestId])).get(requestId),
        question === "resolved"
          ? {
              threadId: childThreadId,
              cancellation: {
                actorCategory: "system",
                reason: "delegated_completion_cleanup",
                recordedAt: DateTime.formatIso(resolved!.resolvedAt!),
              },
            }
          : undefined,
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a delegated task that cannot be stopped fails the walk after its siblings stop", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const parentThreadId = ThreadId.make("thread:stop-partial");
    yield* createWatchingThread(parentThreadId, 6);
    yield* send(parentThreadId, "work", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, "stoppable task");
    const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
    yield* projections.apply({
      id: EventId.make("event:stop-partial:missing-task"),
      type: "subagent.updated",
      threadId: parentThreadId,
      runId: task.runId!,
      nodeId: NodeId.make("node:stop-partial:missing"),
      providerInstanceId: instanceId,
      occurredAt: yield* DateTime.now,
      payload: {
        ...task,
        id: NodeId.make("node:stop-partial:missing"),
        childThreadId: ThreadId.make("thread:stop-partial:missing"),
        startedAt: DateTime.subtract(task.startedAt!, { hours: 1 }),
      },
    });

    const walked = yield* Effect.exit(
      threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("stop-partial"),
      }),
    );
    assert.isTrue(Exit.isFailure(walked));
    assert.deepEqual((yield* threadState(childThreadId)).runs, ["interrupted"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("thread.stop marks a turn it cannot interrupt so a late agent watch is refused", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-lost-session");
    yield* createWatchingThread(threadId, 11);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* projections.apply({
      id: EventId.make("event:stop-lost-session:running"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running", startedAt: now },
    });
    yield* projections.apply({
      id: EventId.make("event:stop-lost-session:turn"),
      type: "provider-turn.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderTurnId.make("provider-turn:stop-lost-session"),
        providerThreadId: run.providerThreadId!,
        nodeId: run.rootNodeId!,
        runAttemptId: run.activeAttemptId!,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });

    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-lost-session"),
      threadId,
    });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(threadId, 12))));
    assert.deepEqual(yield* threadState(threadId), { runs: ["running"], watched: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["missing session", "completed", "failed", "cancelled"] as const)(
  "a native child Stop only settles a confirmed %s outcome and preserves its owner and sibling",
  (providerState) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:native-child-stop");
      yield* createWatchingThread(threadId, 20);
      yield* send(threadId, "owner", "start_immediately");
      yield* delegate(threadId, "native-child-fixture");
      const before = yield* orchestrator.getThreadProjection(threadId);
      const run = before.runs[0]!;
      const now = yield* DateTime.now;
      const subagent = {
        ...before.subagents[0]!,
        origin: "provider_native" as const,
        driver: CLAUDE_PROVIDER,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        nativeTaskRef: {
          driver: CLAUDE_PROVIDER,
          nativeId: "claude-task",
          strength: "strong" as const,
        },
        status: "running" as const,
        startedAt: now,
      };
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:agent"),
        type: "subagent.updated",
        threadId,
        runId: run.id,
        nodeId: subagent.id,
        occurredAt: now,
        payload: subagent,
      });
      const sibling = {
        ...subagent,
        id: NodeId.make("node:native-stop-sibling"),
        childThreadId: null,
      };
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:sibling"),
        type: "subagent.updated",
        threadId,
        runId: run.id,
        nodeId: sibling.id,
        occurredAt: now,
        payload: sibling,
      });
      const item = before.turnItems.find(
        (item) => item.type === "subagent" && item.subagentId === subagent.id,
      )!;
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:item"),
        type: "turn-item.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...item, status: "running", completedAt: null },
      });
      const childRoot = {
        ...before.nodes.find((node) => node.id === run.rootNodeId)!,
        id: NodeId.make("node:native-stop-child-root"),
        threadId: subagent.childThreadId!,
        runId: null,
        parentNodeId: null,
        status: "running" as const,
        countsForRun: false,
        completedAt: null,
      };
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:child-root"),
        type: "node.updated",
        threadId: childRoot.threadId,
        nodeId: childRoot.id,
        occurredAt: now,
        payload: childRoot,
      });
      const childTurnId = ProviderTurnId.make("turn:native-stop-child");
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:child-turn"),
        type: "provider-turn.updated",
        threadId: childRoot.threadId,
        nodeId: childRoot.id,
        occurredAt: now,
        payload: {
          id: childTurnId,
          providerThreadId: ProviderThreadId.make("provider-thread:native-stop-child"),
          nodeId: childRoot.id,
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      const providerThread = before.providerThreads.find(
        (thread) => thread.id === run.providerThreadId,
      )!;
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:provider-thread"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...providerThread,
          driver: CLAUDE_PROVIDER,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          providerSessionId: ProviderSessionId.make("session:native-child-stop"),
        },
      });
      const providerTurnId = ProviderTurnId.make("turn:native-child-stop");
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:provider-turn"),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId: providerThread.id,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId!,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:owner-completed"),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "completed", startedAt: now, completedAt: now },
      });
      yield* send(threadId, "queued", "queue_after_active");
      const stateBefore = yield* threadState(threadId);
      const eventStore = yield* EventStore.EventStoreV2;
      const afterSequence = yield* eventStore.latestSequence({ threadId });
      const confirmedStatus =
        providerState === "completed" || providerState === "failed" || providerState === "cancelled"
          ? providerState
          : null;
      const confirmedOutcome =
        confirmedStatus === null
          ? undefined
          : { status: confirmedStatus, completedAt: now, result: "Actual provider outcome" };
      const commandId = CommandId.make("stop-native-child");
      yield* orchestrator.dispatch({
        type: "subagent.stop",
        commandId,
        threadId,
        runId: run.id,
        subagentId: subagent.id,
      });
      assert.deepEqual(yield* threadState(threadId), stateBefore);
      const effects = yield* sql<{ payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_effect_outbox WHERE command_id = ${commandId}
    `;
      assert.equal(effects.length, 1);
      assert.deepEqual(JSON.parse(effects[0]!.payload_json), {
        type: "provider-turn.interrupt",
        providerSessionId: "session:native-child-stop",
        providerThreadId: providerThread.id,
        providerTurnId,
        subagent: { id: subagent.id, nativeTaskId: "claude-task" },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).subagents[0]?.status,
        "running",
      );
      const unrelated = yield* Effect.exit(
        orchestrator.dispatch({
          type: "subagent.stop",
          commandId: CommandId.make("stop-unknown-child"),
          threadId,
          runId: run.id,
          subagentId: NodeId.make("unknown-child"),
        }),
      );
      assert.isTrue(Exit.isFailure(unrelated));
      yield* TestClock.adjust("1 second");
      yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE command_id != ${commandId}`;
      if (providerState === "missing session") {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* worker.drain();
      } else {
        yield* orchestrator.dispatch({
          type: "thread.background-work.settle",
          commandId: CommandId.make("repair-native-child"),
          threadId,
          providerThreadId: providerThread.id,
          providerTurnId,
          subagent: { id: subagent.id, stoppedAt: now, outcome: confirmedOutcome! },
        });
      }
      const settled = yield* orchestrator.getThreadProjection(threadId);
      const cancelled = settled.subagents.find((task) => task.id === subagent.id)!;
      if (confirmedOutcome === undefined) {
        const events = yield* eventStore.read({ threadId, afterSequence }).pipe(Stream.runCollect);
        assert.isFalse(
          events.some(
            ({ event }) =>
              (event.type === "subagent.updated" ||
                event.type === "node.updated" ||
                event.type === "turn-item.updated") &&
              ["completed", "failed", "cancelled", "interrupted"].includes(event.payload.status),
          ),
        );
        assert.equal(cancelled.status, "running");
        assert.equal(
          (yield* orchestrator.getThreadProjection(childRoot.threadId)).nodes.find(
            (node) => node.id === childRoot.id,
          )?.status,
          "running",
        );
        assert.deepEqual(yield* threadState(threadId), stateBefore);
        return;
      }

      const repaired = yield* eventStore.read({ threadId, afterSequence }).pipe(Stream.runCollect);
      const terminal = repaired.flatMap(({ event }) =>
        (event.type === "subagent.updated" ||
          event.type === "node.updated" ||
          event.type === "turn-item.updated") &&
        event.payload.status === confirmedStatus
          ? [event]
          : [],
      );
      assert.deepEqual(terminal.map((event) => event.type).sort(), [
        "node.updated",
        "subagent.updated",
        "turn-item.updated",
      ]);
      for (const event of terminal) {
        assert.equal(event.nodeId, subagent.id);
        assert.equal(
          DateTime.toEpochMillis(event.payload.completedAt!),
          DateTime.toEpochMillis(confirmedOutcome!.completedAt),
        );
        if (event.type === "subagent.updated" || event.type === "turn-item.updated") {
          assert.isDefined(event.payload.updatedAt);
        }
      }

      assert.equal(cancelled.status, confirmedStatus);
      assert.isNotNull(cancelled.completedAt);
      assert.equal(
        DateTime.toEpochMillis(cancelled.completedAt!),
        DateTime.toEpochMillis(confirmedOutcome!.completedAt),
      );
      assert.equal(cancelled.result, confirmedOutcome!.result);
      assert.equal(
        settled.turnItems.find((candidate) => candidate.id === item.id)?.status,
        confirmedStatus,
      );
      const child = yield* orchestrator.getThreadProjection(childRoot.threadId);
      assert.equal(child.nodes.find((node) => node.id === childRoot.id)?.status, confirmedStatus);
      assert.equal(
        child.providerTurns.find((turn) => turn.id === childTurnId)?.status,
        confirmedStatus,
      );
      assert.isNotNull(child.nodes.find((node) => node.id === childRoot.id)?.completedAt);
      assert.equal(settled.subagents.find((task) => task.id === sibling.id)?.status, "running");
      assert.deepEqual(yield* threadState(threadId), stateBefore);
      yield* TestClock.adjust("1 second");
      const resumedAt = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:resume"),
        type: "subagent.updated",
        threadId,
        runId: run.id,
        nodeId: subagent.id,
        occurredAt: resumedAt,
        payload: { ...cancelled, status: "running", startedAt: resumedAt, completedAt: null },
      });
      yield* orchestrator.dispatch({
        type: "thread.background-work.settle",
        commandId: CommandId.make("old-stop-after-resume"),
        threadId,
        providerThreadId: providerThread.id,
        providerTurnId,
        subagent: { id: subagent.id, stoppedAt: now, outcome: confirmedOutcome },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
          (task) => task.id === subagent.id,
        )?.status,
        "running",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("an unanswered Stop is flagged until Force stop ends the run with its own reason", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:force-stop");
    yield* createWatchingThread(threadId, 6);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const started = yield* orchestrator.getThreadProjection(threadId);
    const run = started.runs[0]!;
    const providerThreadId = run.providerThreadId!;
    const providerTurnId = ProviderTurnId.make("provider-turn:force-stop");
    const apply = (event: Omit<OrchestrationV2DomainEvent, "id" | "threadId">) =>
      projections.apply({
        ...event,
        id: EventId.make(`event:force-stop:${event.type}`),
        threadId,
      } as OrchestrationV2DomainEvent);
    const attempt = started.attempts[0]!;
    const attemptId = attempt.id;
    yield* apply({
      type: "run.updated",
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running", startedAt: now, activeAttemptId: attemptId },
    });
    yield* apply({
      type: "run-attempt.updated",
      occurredAt: now,
      payload: { ...attempt, status: "running", startedAt: now },
    });
    yield* apply({
      type: "provider-turn.updated",
      occurredAt: now,
      payload: {
        id: providerTurnId,
        providerThreadId,
        nodeId: run.rootNodeId!,
        runAttemptId: attemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });
    yield* apply({
      type: "turn-item.updated",
      runId: run.id,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("turn-item:force-stop:interrupt-request"),
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId!,
        providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1_000,
        status: "completed",
        title: "Interrupt requested",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "run_interrupt_request",
        message: "Stopped by user",
      },
    });
    const target = { threadId, providerThreadId, providerTurnId };
    const request = Effect.map(orchestrator.getThreadProjection(threadId), (projection) =>
      projection.turnItems.find((item) => item.type === "run_interrupt_request"),
    );

    yield* orchestrator.dispatch({
      ...target,
      type: "thread.interrupt.unresponsive",
      commandId: CommandId.make("force-stop:unresponsive"),
    });
    const flagged = yield* request;
    assert.isTrue(
      flagged?.type === "run_interrupt_request" && flagged.unresponsiveAt !== undefined,
    );
    assert.deepEqual((yield* threadState(threadId)).runs, ["running"]);

    yield* orchestrator.dispatch({
      ...target,
      type: "thread.background-work.settle",
      commandId: CommandId.make("force-stop:settle"),
      reason: "Force stopped by user",
    });
    const settled = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      settled.runs.map((candidate) => candidate.status),
      ["interrupted"],
    );
    const result = settled.turnItems.find((item) => item.type === "run_interrupt_result");
    assert.equal(
      result?.type === "run_interrupt_result" ? result.message : undefined,
      "Force stopped by user",
    );

    // A provider confirming late changes nothing once the run has ended.
    const late = yield* orchestrator.dispatch({
      ...target,
      type: "thread.interrupt.unresponsive",
      commandId: CommandId.make("force-stop:late-unresponsive"),
    });
    assert.lengthOf(late.storedEvents, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["Stop", "Force stop"] as const)(
  "%s ends a running run whose provider turn already completed",
  (action) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:stop-completed-turn");
      yield* createWatchingThread(threadId, 7);
      yield* send(threadId, "go", "start_immediately");
      const now = yield* DateTime.now;
      const started = yield* orchestrator.getThreadProjection(threadId);
      const run = started.runs[0]!;
      const attempt = started.attempts[0]!;
      const providerThreadId = run.providerThreadId!;
      const providerTurnId = ProviderTurnId.make("provider-turn:stop-completed-turn");
      const apply = (event: Omit<OrchestrationV2DomainEvent, "id" | "threadId">) =>
        projections.apply({
          ...event,
          id: EventId.make(`event:stop-completed-turn:${event.type}`),
          threadId,
        } as OrchestrationV2DomainEvent);
      yield* apply({
        type: "run.updated",
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "running", startedAt: now, activeAttemptId: attempt.id },
      });
      yield* apply({
        type: "run-attempt.updated",
        occurredAt: now,
        payload: { ...attempt, status: "completed", startedAt: now, completedAt: now },
      });
      yield* apply({
        type: "provider-turn.updated",
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId: run.rootNodeId!,
          runAttemptId: attempt.id,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      // The provider session was already released.
      yield* apply({
        type: "provider-thread.updated",
        occurredAt: now,
        payload: {
          ...started.providerThreads.find((thread) => thread.id === providerThreadId)!,
          providerSessionId: ProviderSessionId.make("session:gone"),
        },
      });
      yield* send(threadId, "follow", "queue_after_active");

      if (action === "Stop") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-completed-turn"),
          threadId,
        });
      } else {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        yield* threads.forceStopThread({ threadId });
      }
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      assert.notEqual(stopped.runs[0]?.status, "running", "the stopped run is still running");
      assert.deepInclude(stopped.attempts[0], { status: "completed", completedAt: now });
      assert.isTrue(
        stopped.turnItems.some((item) => item.type === "run_interrupt_result"),
        "the stopped run has no interrupt result",
      );
    }).pipe(Effect.provide(layerTest)),
);

// A finished delegated child whose native subagent the provider never reported ending,
// with no open turn item, and a nested native subagent on that agent's own thread.
it.effect(
  "Stop settles a delegated row whose finished child still records a running native subagent",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentThreadId = ThreadId.make("thread:held-row");
      yield* createWatchingThread(parentThreadId, 30);
      yield* send(parentThreadId, "parent", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "held child");
      const child = yield* orchestrator.getThreadProjection(childThreadId);
      const childRun = child.runs[0]!;
      const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      const now = yield* DateTime.now;
      const nativeThreadId = ThreadId.make("thread:held-row-native");
      const nestedThreadId = ThreadId.make("thread:held-row-nested");
      yield* createWatchingThread(nativeThreadId, 31);
      yield* createWatchingThread(nestedThreadId, 32);
      const nativeProviderThreadId = ProviderThreadId.make("provider-thread:held-row-native");
      const runningRoot = (threadId: ThreadId, id: NodeId) => ({
        ...child.nodes.find((node) => node.id === childRun.rootNodeId)!,
        id,
        rootNodeId: id,
        threadId,
        runId: null,
        parentNodeId: null,
        status: "running" as const,
        countsForRun: false,
        completedAt: null,
      });
      const nativeRoot = runningRoot(nativeThreadId, NodeId.make("node:held-row-native-root"));
      const nestedRoot = runningRoot(nestedThreadId, NodeId.make("node:held-row-nested-root"));
      for (const root of [nativeRoot, nestedRoot]) {
        yield* projections.apply({
          id: EventId.make(`event:held-row:${root.id}`),
          type: "node.updated",
          threadId: root.threadId,
          nodeId: root.id,
          occurredAt: now,
          payload: root,
        });
      }
      yield* projections.apply({
        id: EventId.make("event:held-row:native-turn"),
        type: "provider-turn.updated",
        threadId: nativeThreadId,
        nodeId: nativeRoot.id,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make("turn:held-row-native"),
          providerThreadId: nativeProviderThreadId,
          nodeId: nativeRoot.id,
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      const native = {
        ...task,
        id: NodeId.make("node:held-row-native"),
        threadId: childThreadId,
        runId: childRun.id,
        parentNodeId: childRun.rootNodeId!,
        origin: "provider_native" as const,
        providerThreadId: nativeProviderThreadId,
        childThreadId: nativeThreadId,
        status: "running" as const,
        completionDelivery: undefined,
      };
      yield* projections.apply({
        id: EventId.make("event:held-row:native"),
        type: "subagent.updated",
        threadId: childThreadId,
        runId: childRun.id,
        occurredAt: now,
        payload: native,
      });
      yield* projections.apply({
        id: EventId.make("event:held-row:nested"),
        type: "subagent.updated",
        threadId: nativeThreadId,
        occurredAt: now,
        payload: {
          ...native,
          id: NodeId.make("node:held-row-nested"),
          threadId: nativeThreadId,
          runId: null,
          parentNodeId: nativeRoot.id,
          childThreadId: nestedThreadId,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:held-row:child-completed"),
        type: "run.updated",
        threadId: childThreadId,
        runId: childRun.id,
        occurredAt: now,
        payload: { ...childRun, status: "completed", startedAt: now, completedAt: now },
      });
      yield* orchestrator.recoverDelegatedTasks;
      assert.equal(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]?.status,
        "running",
      );
      const statuses = Effect.gen(function* () {
        const nativeAfter = yield* orchestrator.getThreadProjection(nativeThreadId);
        const nestedAfter = yield* orchestrator.getThreadProjection(nestedThreadId);
        return {
          row: (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]?.status,
          native: (yield* orchestrator.getThreadProjection(childThreadId)).subagents.find(
            (subagent) => subagent.id === native.id,
          )?.status,
          nativeRoot: nativeAfter.nodes.find((node) => node.id === nativeRoot.id)?.status,
          nested: nativeAfter.subagents[0]?.status,
          nestedRoot: nestedAfter.nodes.find((node) => node.id === nestedRoot.id)?.status,
        };
      });

      // The row's Stop: the parent's task, then the child thread.
      yield* orchestrator.dispatch({
        type: "subagent.stop",
        commandId: CommandId.make("held-row:stop-task"),
        threadId: parentThreadId,
        runId: task.runId!,
        subagentId: task.id,
      });
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("held-row:stop-child"),
        threadId: childThreadId,
      });
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* worker.drain();
      assert.deepEqual(yield* statuses, {
        row: "completed",
        native: "interrupted",
        nativeRoot: "interrupted",
        nested: "interrupted",
        nestedRoot: "interrupted",
      });
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { followUp: "started its turn", startedBeforeRelease: true },
  { followUp: "was promoted", startedBeforeRelease: false },
  { followUp: "switched provider instance", startedBeforeRelease: true, switchesInstance: true },
  { followUp: "has fresh context", startedBeforeRelease: true, freshContext: true },
])(
  "Force stop keeps only the session of a queued follow-up that $followUp",
  ({ startedBeforeRelease, switchesInstance = false, freshContext = false }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("thread-stop-force-stop-follow-up");
      const driver = adapter.driver;
      const otherInstanceId = ProviderInstanceId.make("codex-other");
      const eventQueues = new Map<
        ProviderSessionId,
        Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>
      >();
      const started: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const interrupted: Array<ProviderAdapter.ProviderAdapterV2InterruptInput> = [];
      let opened = 0;
      // Fresh context on a one-thread-per-session provider puts the follow-up on its own session.
      // The session itself reports shared threads so fresh-context cleanup leaves the stopped
      // run's session to Force stop, as pending background work would.
      const adapterCapabilities = freshContext
        ? {
            ...CodexProviderCapabilitiesV2,
            sessions: {
              ...CodexProviderCapabilitiesV2.sessions,
              supportsMultipleProviderThreadsPerSession: false,
            },
          }
        : CodexProviderCapabilitiesV2;
      const liveAdapter = (
        instanceId: ProviderInstanceId,
      ): ProviderAdapter.ProviderAdapterV2["Service"] => ({
        ...adapter,
        instanceId,
        getCapabilities: () => Effect.succeed(adapterCapabilities),
        openSession: (input) =>
          Effect.gen(function* () {
            opened += 1;
            const now = yield* DateTime.now;
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
            eventQueues.set(input.providerSessionId, events);
            return yield* ProviderReplayHarness.withReplayThreadPublication(input, {
              instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd,
                model: modelSelection.model,
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(
                    `provider-thread:${input.providerSessionId}:${threadId}`,
                  ),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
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
                  started.push(turn);
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn: {
                      id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                      providerThreadId: turn.providerThread.id,
                      nodeId: turn.rootNodeId,
                      runAttemptId: turn.attemptId,
                      nativeTurnRef: {
                        driver,
                        nativeId: `native:${turn.attemptId}`,
                        strength: "strong",
                      },
                      ordinal: turn.providerTurnOrdinal,
                      status: "running",
                      startedAt: now,
                      completedAt: null,
                    },
                  });
                }),
              steerTurn: () => Effect.die("unused"),
              interruptTurn: (interrupt) => Effect.sync(() => interrupted.push(interrupt)),
              respondToRuntimeRequest: () => Effect.die("unused"),
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            });
          }),
      });
      const threadId = ThreadId.make("thread:force-stop-follow-up");
      const registry = ProviderAdapterRegistry.ProviderAdapterRegistryV2;
      const layerAdapters = Layer.effect(
        registry,
        Effect.map(registry, (adapters) =>
          registry.of({
            ...adapters,
            // The two synthetic accounts expose the same native conversation history.
            getMetadata: (id) =>
              adapters.get(id).pipe(
                Effect.map(({ driver }) => ({
                  driver,
                  continuationKey: "codex:test:shared-sessions",
                  enabled: true,
                  capabilities: adapterCapabilities,
                })),
              ),
          }),
        ),
      ).pipe(
        Layer.provide(
          ProviderAdapterRegistry.layerFromAdapters([
            liveAdapter(instanceId),
            liveAdapter(otherInstanceId),
          ]),
        ),
      );
      // Observe promotion before release, independently of the worker starting the new turn.
      const layerSessionsStartingFollowUpFirst = Layer.effect(
        ProviderSessionManager.ProviderSessionManagerV2,
        Effect.gen(function* () {
          const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const promoted = orchestrator
            .streamStoredEventsFrom({ threadId, afterSequence: 0, eventType: "run.updated" })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === 2 &&
                  event.payload.status === "starting",
              ),
              Stream.runHead,
            );
          return ProviderSessionManager.ProviderSessionManagerV2.of({
            ...sessions,
            releaseUnlessBusy: (input) =>
              promoted.pipe(
                Effect.orDie,
                Effect.andThen(
                  startedBeforeRelease ? worker.drain().pipe(Effect.orDie) : Effect.void,
                ),
                Effect.andThen(sessions.releaseUnlessBusy(input)),
              ),
          });
        }),
      );
      const layerLive = ThreadManagementService.layer.pipe(
        Layer.provide(layerSessionsStartingFollowUpFirst),
        Layer.provideMerge(
          Layer.mergeAll(
            layerDatabase,
            ProjectionStore.layer.pipe(
              Layer.provide(NodeCrypto.layerDigest),
              Layer.provide(layerDatabase),
            ),
            EventStore.layer.pipe(Layer.provide(layerDatabase)),
            EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
            ProviderReplayHarness.layerWithRegistry(
              { name: "thread-stop-force-stop-follow-up" },
              layerAdapters,
              { databaseLayer: layerDatabase, runEffectWorker: false },
            ),
          ),
        ),
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const runningTurn = orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:force-stop-follow-up"),
          threadId,
          projectId: ProjectId.make("project:thread-stop"),
          title: "Force stop follow-up",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const firstRunning = yield* runningTurn;
        yield* send(threadId, "first", "start_immediately");
        yield* worker.drain();
        yield* Fiber.join(firstRunning);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:force-stop-follow-up"),
          threadId,
          messageId: MessageId.make("message:force-stop-follow-up"),
          text: "follow-up",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          ...(switchesInstance
            ? { modelSelection: { ...modelSelection, instanceId: otherInstanceId } }
            : {}),
          ...(freshContext ? { freshContext } : {}),
          createdBy: "user",
          creationSource: "web",
        });

        const result = yield* threads.forceStopThread({ threadId });
        yield* worker.drain();

        assert.deepEqual(
          started.map((turn) => turn.runOrdinal),
          [1, 2],
          "the queued follow-up did not start its turn",
        );
        assert.equal(
          opened,
          switchesInstance || freshContext ? 2 : 1,
          "Force stop tore down the session the follow-up was promoted onto",
        );
        const [stopped, followUp] = [started[0]!, started[1]!];
        const providerSessionId = followUp.providerThread.providerSessionId!;
        assert.equal(
          yield* sessions.isLive(stopped.providerThread.providerSessionId!),
          !switchesInstance && !freshContext,
          "Force stop kept the stopped run's session for a follow-up on another session",
        );
        assert.isFalse(
          interrupted.some((interrupt) =>
            String(interrupt.providerTurnId).includes(followUp.attemptId),
          ),
          "Force stop of the first run interrupted the follow-up's turn",
        );
        assert.isTrue(
          yield* sessions.isLive(providerSessionId),
          "Force stop of the first run released the session the follow-up's turn is running on",
        );
        assert.deepEqual(
          result,
          { outcome: "released", sharedWithThreadIds: [] },
          "Force stop detached the thread the follow-up runs on as if its session were shared",
        );

        // The first run's provider never confirms the stop; the follow-up's turn ends normally.
        yield* Queue.offer(eventQueues.get(providerSessionId)!, {
          type: "turn.terminal",
          driver,
          providerThreadId: followUp.providerThread.id,
          providerTurnId: ProviderTurnId.make(`provider-turn:${followUp.attemptId}`),
          runOrdinal: followUp.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* worker.drain();
        yield* TestClock.adjust("31 minutes");
        assert.isFalse(
          yield* sessions.isLive(providerSessionId),
          "the stopped run's unconfirmed turn kept the session from going idle",
        );
      }).pipe(Effect.provide(layerLive));
    }),
);

it.effect(
  "a child the user resumes after the parent's Stop wakes the parent when it finishes",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parentThreadId = ThreadId.make("thread:stop-resume-parent");
      yield* createWatchingThread(parentThreadId, 3);
      yield* send(parentThreadId, "first", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "resumed child task");
      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      const stopCommandId = CommandId.make("stop-resume-parent");
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: stopCommandId,
        threadId: parentThreadId,
        runId: parentRun.id,
        holdQueue: true,
      });
      yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId: stopCommandId });
      yield* orchestrator.recoverDelegatedTasks;
      const interrupted = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      assert.equal(interrupted.status, "interrupted");
      const childTask = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      assert.equal(childTask.status, "interrupted");

      // The user presses Resume on the stopped child.
      const resumeMessageId = MessageId.make("message:stop-resume-child:resume");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("resume:stop-resume-child"),
        threadId: childThreadId,
        messageId: resumeMessageId,
        text: "",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        manualContinuationOfRunId: interrupted.id,
        createdBy: "user",
        creationSource: "web",
      });
      const resumed = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
        (run) => run.userMessageId === resumeMessageId,
      )!;
      assert.isDefined(resumed.delegatedTaskId);

      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:stop-resume-child:answer"),
        type: "message.updated",
        threadId: childThreadId,
        runId: resumed.id,
        occurredAt: now,
        payload: {
          id: MessageId.make("message:stop-resume-child:answer"),
          threadId: childThreadId,
          runId: resumed.id,
          nodeId: null,
          role: "assistant",
          text: "CHILD_DONE",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "server",
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-resume-child:completed"),
        type: "run.updated",
        threadId: childThreadId,
        runId: resumed.id,
        occurredAt: now,
        payload: { ...resumed, status: "completed", startedAt: now, completedAt: now },
      });
      yield* orchestrator.recoverDelegatedTasks;

      const followup = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id === resumed.delegatedTaskId,
      );
      assert.equal(followup?.status, "completed");
      // The resume came after the Stop, so its result is owed to the parent like any follow-up's.
      assert.notEqual(followup?.completionDelivery?.state, "disposed");
      // Reopening the cohort for the follow-up must not drop the Stop note for the interrupted task.
      const parentProjection = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.deepEqual(
        pendingStoppedDelegatedTasks({
          providerThreadId: parentRun.providerThreadId,
          runs: parentProjection.runs,
          providerTurns: parentProjection.providerTurns,
          attempts: parentProjection.attempts,
          subagents: parentProjection.subagents,
          compactionMessageIds: new Set(),
        }).map((task) => task.id),
        [childTask.id],
      );
    }).pipe(Effect.provide(layerTest)),
);
