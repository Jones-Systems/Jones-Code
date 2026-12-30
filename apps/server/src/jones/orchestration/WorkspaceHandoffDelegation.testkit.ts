/* oxlint-disable t3code/no-mock-soup-in-tests -- Fakes only the handoff's Git, project, setup and legacy-import edges; its service, the orchestrator and the database are real. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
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

const driver = ProviderDriverKind.make("claudeAgent");
const selection = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "synthetic" };
const projectId = ProjectId.make("project:handoff-delegation");
export const parentId = ThreadId.make("thread:handoff-delegation");
const requestId = "handoff-delegation";
const handoffInput = {
  branch: "work/handoff-delegation",
  startFromOrigin: false,
  runSetupScript: true,
  clientRequestId: requestId,
};
const handoffRequest = JSON.stringify({
  callerThreadId: parentId,
  branch: handoffInput.branch,
  baseRef: null,
  startFromOrigin: false,
  runSetupScript: true,
  continuationPrompt: null,
  continuationAttachments: [],
});

type Turn = Parameters<Adapter.ProviderAdapterSessionRuntime["startTurn"]>[0];
type TurnEnd = "completed" | "interrupted";

/** How a steer that the turn never reads ends: refused when the turn does, or declined at once. */
export type UnreadSteer = "never picked up" | "declined";

/** One process per thread, whose turns run until the test or an interrupt ends them. */
const makeProvider = (unreadSteer?: UnreadSteer) => {
  const steerOffered = Deferred.makeUnsafe<void>();
  const steerDeclined = Deferred.makeUnsafe<void>();
  const prompts = new Map<RunId, string>();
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
          for (const steer of unread.values()) {
            if (unreadSteer !== undefined)
              yield* (
                steer.onNativeSteerOutcome?.("refused", steer.message.messageId) ?? Effect.void
              );
            yield* reportSteer(steer, status === "completed" ? "completed" : "cancelled");
          }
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
          prompts.set(turn.runId, turn.message.text);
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
        steerTurn: Effect.fn("WorkspaceHandoffDelegation.steerTurn")(function* (steer) {
          yield* Deferred.succeed(steerOffered, undefined);
          if (unreadSteer === "declined") {
            yield* Deferred.await(steerDeclined);
            return yield* new Adapter.ProviderAdapterSteerDeclinedError({
              driver,
              providerThreadId: steer.providerThread.id,
              providerTurnId: steer.providerTurnId,
            });
          }
          unread.set(steer.message.messageId, steer);
          yield* reportSteer(steer, "pending");
          // As Claude does, report later whether the turn read it.
          if (unreadSteer !== undefined) return "awaiting_native_delivery" as const;
        }),
        compactThread: unused,
        respondToRuntimeRequest: unused,
        readThreadSnapshot: unused,
        rollbackThread: unused,
        forkThread: unused,
      } satisfies Adapter.ProviderAdapterSessionRuntime;
    }),
  });
  return {
    prompts,
    layer: Registry.layerFromAdapters([adapter]),
    steerOffered: Deferred.await(steerOffered),
    /** Lets a provider that declines steers answer the one it was offered. */
    declineSteer: Deferred.succeed(steerDeclined, undefined).pipe(Effect.asVoid),
    complete: (threadId: ThreadId) =>
      Effect.suspend(
        () => active.get(threadId)?.("completed") ?? Effect.die(`No turn on ${threadId}`),
      ),
  };
};

export const isEnded = (status: string) =>
  ["completed", "interrupted", "failed", "cancelled"].includes(status);

/** Keep the queue recovery reader and the policy fixture on the same journal. */
export const handoffJournal = Effect.fn("WorkspaceHandoffDelegation.handoffJournal")(function* (
  sql: SqlClient.SqlClient,
  initial: Conversation.HandoffRecord,
  restarted = false,
) {
  const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

  let record = initial;
  let failBefore: Conversation.HandoffRecord["phase"] | undefined;
  const { threadId } = record;
  if (!restarted)
    yield* sql`INSERT INTO jones_conversation_handoffs(thread_id, record) VALUES (${threadId}, ${yield* encode(record)})`;
  const updateHandoff: Conversation.ConversationPolicy["Service"]["updateHandoff"] = (
    _old,
    patch,
  ) =>
    Effect.suspend(() => {
      if (failBefore !== undefined && patch.phase === failBefore) {
        failBefore = undefined;
        return Effect.fail(
          new Conversation.ConversationWorkspaceError({ threadId, reason: "storage" }),
        );
      }
      record = { ...record, ...patch, revision: record.revision + 1 };
      return encode(record).pipe(
        Effect.flatMap(
          (value) =>
            sql`UPDATE jones_conversation_handoffs SET record=${value} WHERE thread_id=${threadId}`,
        ),
        Effect.orDie,
        Effect.as(record),
      );
    });
  return {
    readHandoff: () =>
      sql<{
        record: string;
      }>`SELECT record FROM jones_conversation_handoffs WHERE thread_id=${threadId}`.pipe(
        Effect.flatMap((rows) => Conversation.decodeHandoff(rows[0]!.record)),
        Effect.orDie,
      ),
    updateHandoff,
    failOnceBefore: (phase: Conversation.HandoffRecord["phase"]) => {
      failBefore = phase;
    },
  };
});

const makeFixture = Effect.fn("WorkspaceHandoffDelegation.makeFixture")(function* (
  provider: ReturnType<typeof makeProvider>,
  restarted = false,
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
  if (!restarted) {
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
  }
  const started = yield* waitFor("the caller's turn", restarted ? () => true : firstRunHasTurn);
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

  const journal = yield* handoffJournal(
    sql,
    {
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
    },
    restarted,
  );
  // The resume is committed at attachment but must not start until setup finishes.
  let setupCount = 0;
  let setupFailure: "start" | "write" | undefined;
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
          readHandoff: journal.readHandoff,
          updateHandoff: journal.updateHandoff,
          markAttached: () => Effect.void,
          dispose: () => Effect.succeed(null),
        }),
        Layer.mock(GitWorkflow.GitWorkflowService)({}),
        Layer.mock(Setup.ProjectSetupScriptRunner)({
          runForThread: () =>
            Effect.gen(function* () {
              setupCount++;
              yield* duringSetup;
              const error = new Setup.ProjectSetupScriptOperationError({
                threadId: parentId,
                worktreePath: process.cwd(),
                operation: "writeCommand",
                cause: "synthetic failure",
              });
              if (setupFailure === "start") return yield* error;
              if (setupFailure === "write")
                return {
                  status: "started" as const,
                  scriptId: "setup",
                  scriptName: "Setup",
                  scriptCommand: "setup",
                  terminalId: "terminal",
                  cwd: process.cwd(),
                  async: false,
                  writeCompletion: Effect.fail(error),
                };
              return { status: "no-script" as const };
            }),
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
    interrupt: orchestrator
      .dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt-caller"),
        threadId: parentId,
        runId: caller.id,
        holdQueue: false,
      })
      .pipe(Effect.asVoid, Effect.orDie),
    failOnceBefore: journal.failOnceBefore,
    failSetup: (where: "start" | "write") => {
      setupFailure = where;
    },
    queueLater: orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("later"),
        threadId: parentId,
        messageId: MessageId.make("later"),
        text: "later user work",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(Effect.asVoid, Effect.orDie),
    setupCount: () => setupCount,
    advanceQueue: orchestrator.resumeQueuedRuns.pipe(Effect.asVoid, Effect.orDie),
    followUpRunning,
    finishFollowUp,
  };
});

export const followUpRun = (projection: OrchestrationV2ThreadProjection) => {
  const message = projection.messages.find(
    ({ notification }) =>
      notification?.source.kind === "system" && notification.summary === "Resumed thread",
  );
  return message === undefined
    ? undefined
    : projection.runs.find((run) => run.userMessageId === message.id);
};

export const wakeRuns = (projection: OrchestrationV2ThreadProjection) => {
  const wakes = new Set(
    projection.messages.flatMap(({ id, delegatedCompletion }) =>
      delegatedCompletion === undefined ? [] : [id],
    ),
  );
  return projection.runs.filter(
    (run) => wakes.has(run.userMessageId) && run.status !== "cancelled",
  );
};

export const delivery = (projection: OrchestrationV2ThreadProjection, taskId: NodeId) =>
  projection.subagents.find(({ id }) => id === taskId)?.completionDelivery?.state;

export type Fixture = Effect.Success<ReturnType<typeof makeFixture>>;

/** Runs a test against a coordinator thread whose first turn is live and can delegate or attach. */
export const scenario = <E>(
  test: (fixture: Fixture) => Effect.Effect<void, E>,
  unreadSteer?: UnreadSteer,
) =>
  Effect.suspend(() => {
    const provider = makeProvider(unreadSteer);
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

/** Stop queue promotion in the dying service, then boot fresh services on its persisted rows. */
export const restartScenario = <E, F>(
  before: (fixture: Fixture) => Effect.Effect<void, E>,
  after: (fixture: Fixture) => Effect.Effect<void, F>,
) =>
  Effect.gen(function* () {
    const databaseLayer = Layer.succeed(SqlClient.SqlClient, yield* SqlClient.SqlClient);
    const run = <Error>(
      restarted: boolean,
      test: (fixture: Fixture) => Effect.Effect<void, Error>,
    ) => {
      const provider = makeProvider();
      return makeFixture(provider, restarted).pipe(
        Effect.flatMap(test),
        Effect.provide(
          Harness.layerWithRegistryAndServices(
            { name: "workspace-handoff-restart" },
            provider.layer,
            {
              databaseLayer,
              runContinuationWorker: true,
              recoverOnStartup: restarted,
              ...(!restarted
                ? {
                    wrapProjectionStore: (store) => ({
                      ...store,
                      canStartQueuedRun: () => Effect.succeed(false),
                    }),
                  }
                : {}),
            },
          ).pipe(Layer.merge(NodeServices.layer)),
        ),
        Effect.scoped,
      );
    };
    yield* run(false, before);
    yield* run(true, after);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));
