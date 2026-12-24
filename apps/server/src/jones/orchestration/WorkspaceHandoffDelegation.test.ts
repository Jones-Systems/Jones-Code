/* oxlint-disable t3code/no-mock-soup-in-tests -- Fakes only the handoff's Git, project, setup and legacy-import edges; its service, the orchestrator and the database are real. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  type NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Adapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as Harness from "../../../testkit/ProviderReplayHarness.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as Worktree from "../../mcp/WorktreeMcpService.ts";
import { ClaudeProviderCapabilities } from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Registry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Sessions from "../../orchestration-v2/ProviderSessionManager.ts";
import * as Executor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as Legacy from "../../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Projects from "../../project/ProjectService.ts";
import * as Setup from "../../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VcsStatus from "../../vcs/VcsStatusBroadcaster.ts";
import * as Conversation from "../conversationWorkspace/ConversationPolicy.ts";
import { layerNoTaskFolders } from "./ProviderTurnStart.testkit.ts";

// Attaching a worktree ends the calling run. The tasks that run delegated keep working, so
// their results must still reach the thread. Only an owner's Stop gives them up.

const driver = ProviderDriverKind.make("claudeAgent");
const selection = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "synthetic" };
const projectId = ProjectId.make("project:handoff-delegation");
const parentId = ThreadId.make("thread:handoff-delegation");
const requestId = "handoff-delegation";
const handoffInput = {
  branch: "work/handoff-delegation",
  startFromOrigin: false,
  runSetupScript: true,
  continuationPrompt: "continue in the worktree",
  clientRequestId: requestId,
};
const handoffRequest = JSON.stringify({
  callerThreadId: parentId,
  branch: handoffInput.branch,
  baseRef: null,
  startFromOrigin: false,
  runSetupScript: true,
  continuationPrompt: handoffInput.continuationPrompt,
  continuationAttachments: [],
});

type Turn = Parameters<Adapter.ProviderAdapterSessionRuntime["startTurn"]>[0];
type TurnEnd = "completed" | "interrupted";

/** One process per thread, whose turns run until the test or an interrupt ends them. */
const makeProvider = () => {
  const active = new Map<ThreadId, (status: TurnEnd) => Effect.Effect<void>>();
  const unused = () => Effect.die("Unexpected fake-provider operation");
  const adapter = Adapter.ProviderAdapter.of({
    instanceId: selection.instanceId,
    driver,
    getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" } as const),
    openSession: Effect.fn("WorkspaceHandoffDelegation.openSession")(function* (input) {
      const events = yield* Queue.unbounded<
        Adapter.ProviderAdapterEvent,
        Adapter.ProviderAdapterEventStreamError
      >();
      const now = yield* DateTime.now;
      const generation =
        input.runtimeLifecycle === undefined
          ? "synthetic"
          : yield* input.runtimeLifecycle.reserve(input.threadId);
      if (input.runtimeLifecycle !== undefined)
        yield* input.runtimeLifecycle.admit({
          runtimeGeneration: generation,
          threadId: input.threadId,
        });
      const bind = (providerThread: OrchestrationV2ProviderThread) => {
        const identity = {
          runtimeGeneration: generation,
          requested: Adapter.requestedRuntimeIdentity(selection, driver),
          observed: Adapter.unobservedRuntimeIdentity(),
        };
        return input.runtimeLifecycle === undefined
          ? Effect.succeed({ ...providerThread, runtimeIdentity: identity })
          : input.runtimeLifecycle.bind({ providerThread, ...identity });
      };
      const unread = new Map<MessageId, Adapter.ProviderAdapterSteerInput>();
      const reportSteer = (
        steer: Adapter.ProviderAdapterSteerInput,
        status: "pending" | "completed" | "cancelled",
      ) =>
        Queue.offer(events, {
          type: "steer.updated",
          driver,
          threadId: steer.threadId,
          runId: steer.runId,
          messageId: steer.message.messageId,
          status,
        }).pipe(Effect.asVoid);
      const end = (turn: Turn, status: TurnEnd) =>
        Effect.gen(function* () {
          active.delete(turn.threadId);
          for (const steer of unread.values())
            yield* reportSteer(steer, status === "completed" ? "completed" : "cancelled");
          unread.clear();
          yield* Queue.offer(events, {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThread.id,
            providerTurnId: ProviderTurnId.make(`turn:${turn.runId}`),
            runOrdinal: turn.runOrdinal,
            status,
            failure: null,
            threadDisposition: "reusable",
          });
        });
      return {
        instanceId: selection.instanceId,
        driver,
        providerSessionId: input.providerSessionId,
        providerSession: {
          id: input.providerSessionId,
          driver,
          providerInstanceId: selection.instanceId,
          status: "ready",
          cwd: input.runtimePolicy.cwd ?? process.cwd(),
          model: selection.model,
          capabilities: ClaudeProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.fromQueue(events),
        hasPendingBackgroundWork: Effect.succeed(false),
        ensureThread: (value) =>
          bind({
            id:
              value.existingProviderThread?.id ??
              ProviderThreadId.make(`provider-thread:${value.threadId}`),
            driver,
            providerInstanceId: selection.instanceId,
            providerSessionId: input.providerSessionId,
            appThreadId: value.threadId,
            ownerNodeId: null,
            nativeThreadRef: {
              driver,
              nativeId: `native:${value.threadId}`,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            contextUsage: null,
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          }),
        resumeThread: ({ providerThread }) =>
          bind({ ...providerThread, providerSessionId: input.providerSessionId }),
        startTurn: Effect.fn("WorkspaceHandoffDelegation.startTurn")(function* (turn) {
          active.set(turn.threadId, (status) => end(turn, status));
          yield* Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: {
              id: ProviderTurnId.make(`turn:${turn.runId}`),
              providerThreadId: turn.providerThread.id,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: { driver, nativeId: `turn:${turn.runId}`, strength: "strong" },
              ordinal: turn.runOrdinal,
              status: "running",
              startedAt: yield* DateTime.now,
              completedAt: null,
            },
          });
        }),
        interruptTurn: (value) =>
          Effect.suspend(
            () => active.get(value.providerThread.appThreadId!)?.("interrupted") ?? Effect.void,
          ),
        // As Claude does, a steer waits to be read, and an interrupt drops it unread.
        reportsSteerAcceptance: true,
        steerTurn: (steer) => {
          unread.set(steer.message.messageId, steer);
          return reportSteer(steer, "pending");
        },
        compactThread: unused,
        respondToRuntimeRequest: unused,
        readThreadSnapshot: unused,
        rollbackThread: unused,
        forkThread: unused,
      } satisfies Adapter.ProviderAdapterSessionRuntime;
    }),
  });
  return {
    layer: Registry.layerFromAdapters([adapter]),
    complete: (threadId: ThreadId) =>
      Effect.suspend(
        () => active.get(threadId)?.("completed") ?? Effect.die(`No turn on ${threadId}`),
      ),
  };
};

const isEnded = (status: string) =>
  ["completed", "interrupted", "failed", "cancelled"].includes(status);

const makeFixture = Effect.fn("WorkspaceHandoffDelegation.makeFixture")(function* (
  provider: ReturnType<typeof makeProvider>,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const sessions = yield* Sessions.ProviderSessionManagerV2;
  const executor = yield* Executor.ThreadCommandExecutor;
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService.pipe(
    Effect.provide(
      ThreadManagement.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
            Layer.succeed(Sessions.ProviderSessionManagerV2, sessions),
            Layer.succeed(Executor.ThreadCommandExecutor, executor),
            Layer.succeed(ServerSettings.ServerSettingsService, settings),
            Layer.mock(Legacy.LegacyV1ThreadImporter)({}),
            Receipts.layer.pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, sql))),
          ),
        ),
      ),
    ),
  );
  const waitFor = Effect.fn("WorkspaceHandoffDelegation.waitFor")(function* (
    label: string,
    predicate: (value: OrchestrationV2ThreadProjection) => boolean,
    threadId: ThreadId = parentId,
  ) {
    const read = orchestrator.getThreadSnapshot(threadId);
    const current = yield* read;
    if (predicate(current.projection)) return current.projection;
    return yield* sink.stream({ threadId, afterSequence: current.snapshotSequence }).pipe(
      Stream.mapEffect(() => read),
      Stream.map(({ projection }) => projection),
      Stream.filter(predicate),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
      Effect.timeoutOrElse({
        duration: "12 seconds",
        orElse: () => Effect.die(new Error(`Timed out waiting for ${label}`)),
      }),
      Effect.orDie,
    );
  });
  const runWithTurn = (runId: RunId) => (projection: OrchestrationV2ThreadProjection) => {
    const run = projection.runs.find(({ id }) => id === runId);
    return (
      run?.status === "running" &&
      projection.providerTurns.some(
        (turn) => turn.runAttemptId === run.activeAttemptId && turn.status === "running",
      )
    );
  };
  const firstRunHasTurn = (p: OrchestrationV2ThreadProjection) =>
    p.runs[0] !== undefined && runWithTurn(p.runs[0].id)(p);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create"),
    threadId: parentId,
    projectId,
    title: "Coordinator",
    modelSelection: selection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("start"),
    threadId: parentId,
    messageId: MessageId.make("initial"),
    text: "delegate, then attach a worktree",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  const started = yield* waitFor("the caller's turn", firstRunHasTurn);
  const caller = started.runs[0]!;

  const delegate = Effect.fn("WorkspaceHandoffDelegation.delegate")(function* (
    name: string,
    completionWake: "always" | "settled_only" = "always",
  ) {
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`delegate:${name}`),
      parentThreadId: parentId,
      parentRunId: caller.id,
      parentNodeId: caller.rootNodeId!,
      task: `work ${name}`,
      title: name,
      modelSelection: selection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake,
      createdBy: "agent",
      creationSource: "mcp",
    });
    const task = (yield* orchestrator.getThreadProjection(parentId)).subagents.find(
      ({ title }) => title === name,
    )!;
    yield* waitFor(`${name}'s turn`, firstRunHasTurn, task.childThreadId!);
    return {
      taskId: task.id,
      finish: provider
        .complete(task.childThreadId!)
        .pipe(
          Effect.andThen(
            waitFor(`${name}'s result`, (p) =>
              isEnded(p.subagents.find(({ id }) => id === task.id)!.status),
            ),
          ),
        ),
    };
  });
  const delegateRemotely = Effect.fn("WorkspaceHandoffDelegation.delegateRemotely")(function* () {
    yield* orchestrator.dispatch({
      type: "delegated_task.remote.request",
      commandId: CommandId.make("delegate:remote"),
      parentThreadId: parentId,
      parentRunId: caller.id,
      parentNodeId: caller.rootNodeId!,
      task: "work remotely",
      title: "remote",
      driver: ProviderDriverKind.make("remote"),
      modelSelection: selection,
      remoteChild: {
        environmentId: EnvironmentId.make("environment:box"),
        threadId: ThreadId.make("thread:on-the-box"),
        label: "Box",
      },
      completionWake: "always",
    });
    const task = (yield* orchestrator.getThreadProjection(parentId)).subagents[0]!;
    return {
      taskId: task.id,
      finish: orchestrator.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make("complete:remote"),
        parentThreadId: parentId,
        taskId: task.id,
        status: "completed",
        result: "done remotely",
      }),
    };
  });

  let record: Conversation.HandoffRecord = {
    revision: 1,
    members: [parentId],
    threadId: parentId,
    requestId,
    request: handoffRequest,
    commit: "synthetic-commit",
    baseRef: "main",
    startedFromOrigin: false,
    phase: "checkout_created",
    path: process.cwd(),
    setup: null,
    result: null,
  };
  // Setup runs after the attach commits and before the follow-up is sent.
  let duringSetup: Effect.Effect<void> = Effect.void;
  const worktree = yield* Worktree.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(ThreadManagement.ThreadManagementService, threads),
        layerNoTaskFolders,
        Layer.succeed(ServerSettings.ServerSettingsService, settings),
        Layer.mock(Projects.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              id: projectId,
              title: "Synthetic",
              workspaceRoot: process.cwd(),
              repositoryIdentity: null,
              faviconPath: null,
              defaultModelSelection: selection,
              defaultThreadEnvMode: null,
              scripts: [],
              createdAt: "2026-12-24T00:00:00Z",
              updatedAt: "2026-12-24T00:00:00Z",
              deletedAt: null,
            }),
        }),
        Layer.mock(Conversation.ConversationPolicy)({
          ownsPath: () => false,
          registerTurnAttachment: () => Effect.void,
          lookup: () => Effect.succeed(null),
          readHandoff: () => Effect.succeed(record),
          updateHandoff: (_old, patch) =>
            Effect.sync(() => (record = { ...record, ...patch, revision: record.revision + 1 })),
          markAttached: () => Effect.void,
          dispose: () => Effect.succeed(null),
        }),
        Layer.mock(GitWorkflow.GitWorkflowService)({}),
        Layer.mock(Setup.ProjectSetupScriptRunner)({
          runForThread: () =>
            Effect.suspend(() => duringSetup).pipe(Effect.as({ status: "no-script" as const })),
        }),
        Layer.mock(VcsStatus.VcsStatusBroadcaster)({}),
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  );
  const attach = (setup: Effect.Effect<void> = Effect.void, callerRunId = caller.id) =>
    Effect.suspend(() => {
      duringSetup = setup;
      return worktree.handoff(
        {
          environmentId: EnvironmentId.make("synthetic"),
          issuedAt: 0,
          requestNamespace: "handoff-delegation",
          capabilities: new Set(["worktree"]),
          client: undefined,
          thread: {
            threadId: parentId,
            providerInstanceId: selection.instanceId,
            providerSessionId: started.providerThreads[0]!.providerSessionId!,
          },
        },
        handoffInput,
        callerRunId,
      );
    });
  // The harness has no worker for the Stop that follows to each child, so the children here
  // finish on their own afterwards, as one that beats its own Stop does.
  const stop = orchestrator
    .dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop"),
      threadId: parentId,
      stopDelegatedTasks: false,
    })
    .pipe(Effect.asVoid, Effect.orDie);
  const followUpRunning = waitFor("the follow-up's turn", (p) => {
    const run = followUpRun(p);
    return run !== undefined && runWithTurn(run.id)(p);
  });
  const finishFollowUp = Effect.gen(function* () {
    const run = followUpRun(yield* followUpRunning)!;
    yield* provider.complete(parentId);
    yield* waitFor(
      "the follow-up to end",
      (p) => p.runs.find(({ id }) => id === run.id)?.status === "completed",
    );
  });
  return {
    provider,
    waitFor,
    runWithTurn,
    delegate,
    delegateRemotely,
    attach,
    stop,
    followUpRunning,
    finishFollowUp,
  };
});

const followUpRun = (projection: OrchestrationV2ThreadProjection) => {
  const message = projection.messages.find(({ text }) => text === handoffInput.continuationPrompt);
  return message === undefined
    ? undefined
    : projection.runs.find((run) => run.userMessageId === message.id);
};

const wakeRuns = (projection: OrchestrationV2ThreadProjection) => {
  const wakes = new Set(
    projection.messages.flatMap(({ id, delegatedCompletion }) =>
      delegatedCompletion === undefined ? [] : [id],
    ),
  );
  return projection.runs.filter(
    (run) => wakes.has(run.userMessageId) && run.status !== "cancelled",
  );
};

const delivery = (projection: OrchestrationV2ThreadProjection, taskId: NodeId) =>
  projection.subagents.find(({ id }) => id === taskId)?.completionDelivery?.state;

type Fixture = Effect.Success<ReturnType<typeof makeFixture>>;

/** Runs the one wake the tasks are owed and checks nothing else follows it. */
const expectOneWake = Effect.fn("WorkspaceHandoffDelegation.expectOneWake")(function* (
  fixture: Fixture,
  taskId: NodeId,
  earlierWakes: ReadonlyArray<RunId> = [],
) {
  assert.notEqual(
    delivery(yield* fixture.waitFor("the thread", () => true), taskId),
    "disposed",
    "the attach discarded the result",
  );
  const nextWake = (p: OrchestrationV2ThreadProjection) =>
    wakeRuns(p).find(({ id }) => !earlierWakes.includes(id));
  const woken = yield* fixture.waitFor("the wake's turn", (p) => {
    const run = nextWake(p);
    return run !== undefined && fixture.runWithTurn(run.id)(p);
  });
  const wake = nextWake(woken)!;
  yield* fixture.provider.complete(parentId);
  const settled = yield* fixture.waitFor(
    "the wake to settle its result",
    (p) =>
      p.runs.find(({ id }) => id === wake.id)?.status === "completed" &&
      delivery(p, taskId) === "delivered",
  );
  assert.deepEqual(
    wakeRuns(settled).map(({ id }) => id),
    [...earlierWakes, wake.id],
  );
  assert.isTrue(settled.runs.every(({ status }) => isEnded(status)));
});

const scenario = <E>(test: (fixture: Fixture) => Effect.Effect<void, E>) =>
  Effect.suspend(() => {
    const provider = makeProvider();
    return makeFixture(provider).pipe(
      Effect.flatMap(test),
      Effect.provide(
        Harness.layerWithRegistryAndServices(
          { name: "workspace-handoff-delegation" },
          provider.layer,
          { runContinuationWorker: true },
        ).pipe(Layer.merge(NodeServices.layer)),
      ),
      Effect.scoped,
    );
  });

it.live.each(["always", "settled_only"] as const)(
  "a local child that finishes after the attach wakes its parent once: %s",
  (completionWake) =>
    scenario((f) =>
      Effect.gen(function* () {
        const child = yield* f.delegate("late", completionWake);
        yield* f.attach();
        yield* f.finishFollowUp;
        yield* child.finish;
        yield* expectOneWake(f, child.taskId);
      }),
    ),
);

it.live("a remote child that finishes after the attach wakes its parent once", () =>
  scenario((f) =>
    Effect.gen(function* () {
      const child = yield* f.delegateRemotely();
      yield* f.attach();
      yield* f.finishFollowUp;
      yield* child.finish;
      yield* expectOneWake(f, child.taskId);
    }),
  ),
);

it.live("a result the caller had not read before the attach still wakes the parent once", () =>
  scenario((f) =>
    Effect.gen(function* () {
      const child = yield* f.delegate("early");
      yield* child.finish;
      yield* f.waitFor("the result to be queued on the caller", (p) =>
        p.turnItems.some(({ type, status }) => type === "notification" && status === "pending"),
      );
      yield* f.attach();
      yield* f.finishFollowUp;
      yield* expectOneWake(f, child.taskId);
    }),
  ),
);

it.live("a wake that attaches a worktree keeps the results its siblings still owe", () =>
  scenario((f) =>
    Effect.gen(function* () {
      const first = yield* f.delegate("first");
      const second = yield* f.delegate("second");
      yield* f.provider.complete(parentId);
      yield* f.waitFor("the caller to end", (p) => isEnded(p.runs[0]!.status));
      yield* first.finish;
      const woken = yield* f.waitFor("the first wake's turn", (p) => {
        const run = wakeRuns(p)[0];
        return run !== undefined && f.runWithTurn(run.id)(p);
      });
      yield* f.attach(Effect.void, wakeRuns(woken)[0]!.id);
      yield* f.finishFollowUp;
      yield* second.finish;
      yield* expectOneWake(f, second.taskId, [wakeRuns(woken)[0]!.id]);
    }),
  ),
);

/** The stopped thread stays quiet when a child that outran its own Stop reports. */
const expectDiscarded = Effect.fn("WorkspaceHandoffDelegation.expectDiscarded")(function* (
  fixture: Fixture,
  child: Effect.Success<ReturnType<Fixture["delegate"]>>,
  runCount: number,
) {
  yield* fixture.waitFor("every run to end", (p) => p.runs.every(({ status }) => isEnded(status)));
  yield* child.finish;
  const stopped = yield* fixture.waitFor("the child's result", (p) =>
    isEnded(p.subagents[0]!.status),
  );
  assert.equal(delivery(stopped, child.taskId), "disposed");
  assert.equal(stopped.runs[0]!.delegatedCompletion?.disposition, "stopped");
  assert.lengthOf(stopped.runs, runCount);
  return stopped;
});

it.live("an owner's Stop still discards the results", () =>
  scenario((f) =>
    Effect.gen(function* () {
      const child = yield* f.delegate("stopped");
      yield* f.stop;
      yield* expectDiscarded(f, child, 1);
    }),
  ),
);

it.live("an owner's Stop after the attach discards the results", () =>
  scenario((f) =>
    Effect.gen(function* () {
      const child = yield* f.delegate("stopped-later");
      yield* f.attach();
      yield* f.followUpRunning;
      yield* f.stop;
      yield* expectDiscarded(f, child, 2);
    }),
  ),
);

it.live.each(["caller still ending", "caller ended"] as const)(
  "an owner's Stop between the attach and its follow-up cancels the follow-up: %s",
  (moment) =>
    scenario((f) =>
      Effect.gen(function* () {
        const child = yield* f.delegate("abandoned");
        const callerEnded = f.waitFor("the caller to end", (p) => isEnded(p.runs[0]!.status));
        const result = yield* f.attach(
          moment === "caller ended"
            ? callerEnded.pipe(Effect.orDie, Effect.andThen(f.stop))
            : f.stop,
        );
        assert.equal(result.continuation.status, "skipped");
        assert.isUndefined(followUpRun(yield* expectDiscarded(f, child, 1)));
      }),
    ),
);

it.live("an owner's Stop just before the attach cancels the follow-up and the results", () =>
  scenario((f) =>
    Effect.gen(function* () {
      const child = yield* f.delegate("stopped-first");
      yield* f.stop;
      const result = yield* f.attach();
      assert.equal(result.continuation.status, "skipped");
      const stopped = yield* expectDiscarded(f, child, 1);
      assert.isUndefined(followUpRun(stopped));
      assert.isFalse(
        stopped.turnItems.some(
          (item) => item.type === "run_interrupt_request" && item.message === "Workspace changed.",
        ),
      );
    }),
  ),
);
