/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as ScopedTaskStop from "./StopIngress.ts";
import * as LaunchCancellation from "./LaunchCancellation.ts";
import * as Access from "../../mcp/McpToolAccess.ts";
import * as InProcessMcp from "../../mcp/McpHttpServer.ts";
import * as DelegationIntents from "./IntentStore.ts";
import { acceptingSendReceipts } from "./RemoteDelegation.testkit.ts";
import * as CoreFollowUpOwner from "../orchestration/FollowUpCommandOwnerLayer.ts";
import type {
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadWaitResult,
} from "@t3tools/contracts";
import {
  AuthSessionId,
  OrchestratorMcpDelegateTaskResult,
  AuthAdministrativeScopes,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadWaitInput,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as TestClock from "effect/testing/TestClock";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as RemoteAdmission from "../remoteAdmission/RemoteAdmission.ts";
import * as AdmissionIntake from "../remoteAdmissionIntegration/RemoteAdmissionIntake.ts";
import * as AdmissionCancel from "../remoteAdmissionIntegration/cancelTool.ts";
import { syntheticReceiverLayers } from "../remoteAdmissionIntegration/receiver.testkit.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2Run,
  type OrchestratorMcpThreadReadInput,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  type Project,
  type RepositoryIdentity,
  RunId,
  type ServerProvider,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ThreadHandoff from "../../peer/handoff/ThreadHandoff.ts";
import * as HandoffImport from "../../peer/handoff/HandoffImport.ts";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlStatement from "effect/sql/Statement";
import * as Digest from "effect/crypto/Digest";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { McpSchema, McpServer, type Tool } from "effect/ai";

import * as ServerConfig from "../../config.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import { idleThreadProjection, liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as SupersededTerminalTrace from "../orchestration/SupersededTerminalTrace.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../../peer/PeerLinks.testkit.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as PeerLinkRequests from "../../peer/PeerLinkRequests.ts";
import * as Fiber from "effect/Fiber";

// The laptop's agent delegates a task to the box through a link. The box is
// its real /mcp behind real OAuth, with one thread the test finishes; the
// laptop is its real orchestrator and toolkits. The parent here wakes as it
// would for a local child.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };

type LaunchedWith = Pick<
  ThreadLaunch.ThreadLaunchInput,
  "modelSelection" | "runtimeMode" | "interactionMode" | "workspaceStrategy"
>;

/** The thread the box launches for the task, which the test finishes. */
interface TimelineEntry {
  readonly id: TurnItemId;
  readonly runId: RunId;
  readonly text: string;
  readonly type: "assistant_message" | "error";
}

interface BoxThread {
  readonly timeline: Ref.Ref<ReadonlyArray<TimelineEntry> | null>;
  readonly pageSize: Ref.Ref<number>;
  readonly holdRefill: Ref.Ref<boolean>;
  readonly beforeTail: Ref.Ref<Effect.Effect<void>>;
  readonly launched: Ref.Ref<ThreadId | null>;
  readonly launchCalls: Ref.Ref<ReadonlyArray<ThreadLaunch.ThreadLaunchInput>>;
  /** The link session that launched it, as the box stamps it. */
  readonly linkOrigin: Ref.Ref<{ readonly sessionId: string; readonly label: string } | null>;
  /** The parent the launch names, so the thread there can link back to it. */
  readonly delegatedFrom: Ref.Ref<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>;
  /** The model and modes it was launched with. */
  readonly launchedWith: Ref.Ref<LaunchedWith | null>;
  /** The first message the thread there was launched with. */
  readonly message: Ref.Ref<string | null>;
  readonly status: Ref.Ref<OrchestrationV2Run["status"]>;
  readonly reply: Ref.Ref<string | null>;
  readonly error: Ref.Ref<string | null>;
  readonly laterError: Ref.Ref<string | null>;
  /** A later run's reply, after the task's own, as a follow-up message would leave. */
  readonly laterReply: Ref.Ref<string | null>;
  readonly laterRun: Ref.Ref<OrchestrationV2Run | null>;
  readonly queuedRun: Ref.Ref<OrchestrationV2Run | null>;
  readonly waitStarted: Deferred.Deferred<void>;
  /** The reply of a run queued there behind the later one; once set, the thread settles on it. */
  readonly queuedReply: Ref.Ref<string | null>;
  /** A run there restarted, which its continuation finished with this reply. */
  readonly restart: Ref.Ref<{ readonly of: RunId; readonly reply: string } | null>;
  /** The model the provider there reported running the task's run. */
  readonly executedModel: Ref.Ref<string | null>;
  /** The run each wait asked for, in order. */
  readonly waitedFor: Ref.Ref<ReadonlyArray<RunId | undefined>>;
  /** The thread's run ends with a task of its own still running, whose result wakes it again. */
  readonly nested: Ref.Ref<boolean>;
  /** Completed once a wait there blocks on that task. */
  readonly nestedWaiting: Deferred.Deferred<void>;
  /** That task settled and the run it woke answered, with `laterReply`. */
  readonly nestedSettled: Deferred.Deferred<void>;
  /** Waiting there fails with this, as a thread deleted there does. */
  readonly gone: Ref.Ref<boolean>;
  readonly interrupted: Ref.Ref<number>;
  /** What each interrupt or stop there did, once per command id. */
  readonly stops: Ref.Ref<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>;
  /** The launch starts no run, as one recorded before its run was kept. */
  readonly runless: Ref.Ref<boolean>;
  readonly launchLookupEvidence: Ref.Ref<"original" | "shell" | "ambiguous">;
  /** An attributed run can age out of the bounded read without changing the wait result. */
  readonly omitRunFromReads: Ref.Ref<boolean>;
  /** Completed on the first interrupt there. */
  readonly interruptedOnce: Deferred.Deferred<void>;
  readonly finished: Deferred.Deferred<void>;
  /** Ends the later run a message sent there started, for a wait pinned to it. */
  readonly laterFinished: Deferred.Deferred<void>;
  /** While set, reading the thread there waits: completed once a read starts, released by `releaseRead`. */
  readonly holdRead: Ref.Ref<boolean>;
  readonly readStarted: Deferred.Deferred<void>;
  readonly releaseRead: Deferred.Deferred<void>;
  readonly holdFirstStop: Ref.Ref<boolean>;
  readonly stopStarted: Deferred.Deferred<void>;
  readonly releaseStop: Deferred.Deferred<void>;
  /** Messages sent to the thread there after its launch, each starting a later run. */
  readonly sent: Ref.Ref<ReadonlyArray<string>>;
  /** Runs as the launch there is answered, before the laptop hears back. */
  readonly afterLaunch: Ref.Ref<Effect.Effect<void>>;
}

const makeBoxThread = Effect.gen(function* () {
  return {
    timeline: yield* Ref.make<ReadonlyArray<TimelineEntry> | null>(null),
    pageSize: yield* Ref.make(1),
    holdRefill: yield* Ref.make(false),
    beforeTail: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    launched: yield* Ref.make<ThreadId | null>(null),
    launchCalls: yield* Ref.make<ReadonlyArray<ThreadLaunch.ThreadLaunchInput>>([]),
    linkOrigin: yield* Ref.make<{ readonly sessionId: string; readonly label: string } | null>(
      null,
    ),
    delegatedFrom: yield* Ref.make<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>(null),
    launchedWith: yield* Ref.make<LaunchedWith | null>(null),
    message: yield* Ref.make<string | null>(null),
    status: yield* Ref.make<OrchestrationV2Run["status"]>("running"),
    reply: yield* Ref.make<string | null>("Working…"),
    error: yield* Ref.make<string | null>(null),
    laterError: yield* Ref.make<string | null>(null),
    laterReply: yield* Ref.make<string | null>(null),
    laterRun: yield* Ref.make<OrchestrationV2Run | null>(null),
    queuedRun: yield* Ref.make<OrchestrationV2Run | null>(null),
    waitStarted: yield* Deferred.make<void>(),
    queuedReply: yield* Ref.make<string | null>(null),
    restart: yield* Ref.make<{ readonly of: RunId; readonly reply: string } | null>(null),
    executedModel: yield* Ref.make<string | null>(null),
    waitedFor: yield* Ref.make<ReadonlyArray<RunId | undefined>>([]),
    nested: yield* Ref.make(false),
    nestedWaiting: yield* Deferred.make<void>(),
    nestedSettled: yield* Deferred.make<void>(),
    gone: yield* Ref.make(false),
    interrupted: yield* Ref.make(0),
    stops: yield* Ref.make<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>([]),
    runless: yield* Ref.make(false),
    launchLookupEvidence: yield* Ref.make<"original" | "shell" | "ambiguous">("original"),
    omitRunFromReads: yield* Ref.make(false),
    interruptedOnce: yield* Deferred.make<void>(),
    finished: yield* Deferred.make<void>(),
    laterFinished: yield* Deferred.make<void>(),
    holdRead: yield* Ref.make(false),
    readStarted: yield* Deferred.make<void>(),
    releaseRead: yield* Deferred.make<void>(),
    holdFirstStop: yield* Ref.make(false),
    stopStarted: yield* Deferred.make<void>(),
    releaseStop: yield* Deferred.make<void>(),
    sent: yield* Ref.make<ReadonlyArray<string>>([]),
    afterLaunch: yield* Ref.make<Effect.Effect<void>>(Effect.void),
  } satisfies BoxThread;
});

/** The box's projects: more than a page, with this repository's last. */
const boxProjects: ReadonlyArray<Project> = [
  ...Array.from({ length: 120 }, (_, index) => ({
    id: ProjectId.make(`project:box-other-${index}`),
    title: `other ${index}`,
    workspaceRoot: `/srv/other-${index}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  })),
  {
    id: boxProject,
    title: "app",
    workspaceRoot: "/srv/app",
    repositoryIdentity: {
      canonicalKey: "github.com/acme/app",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:acme/app.git",
      },
    },
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  },
];

const serveBox = (thread: BoxThread) => {
  return servePeer(box, boxToolkitLayer(thread));
};

const boxRunId = RunId.make("run:box");
const boxLaterRunId = RunId.make("run:box-later");
const boxQueuedRunId = RunId.make("run:box-queued");
const continuationOf = (runId: RunId) => RunId.make(`${runId}:restarted`);

const unreachedBoxPort = () =>
  Effect.die(new Error("The box runs no orchestrator; its remote ports are never reached."));
/**
 * The box's toolkits capture the orchestrator only as they are built. Its sends are
 * answered by this fixture's threads, so these ports fail fast if a test ever reaches them.
 */
const boxOrchestratorPorts: Pick<
  Orchestrator.OrchestratorV2Shape,
  "remoteSendReceipts" | "followUpCommandOwner" | "recoverUsageLimitObligations"
> = {
  recoverUsageLimitObligations: Effect.void,
  remoteSendReceipts: {
    available: Effect.succeed(false),
    lookup: unreachedBoxPort,
    withSendCommit: unreachedBoxPort,
    pruneBefore: unreachedBoxPort,
    guardPreparation: unreachedBoxPort,
  },
  followUpCommandOwner: {
    inParentTransaction: unreachedBoxPort,
    assertParentCaller: unreachedBoxPort,
    dispatch: unreachedBoxPort,
  },
};

type ScopedStopInput = Tool.Parameters<typeof ScopedTaskStop.StopDelegatedTaskTool>;

const boxToolkitLayer = (thread: BoxThread) => {
  const runId = boxRunId;
  const interrupts = new Set<string>();
  const shellOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      if ((yield* Ref.get(thread.launched)) !== threadId) return null;
      const linkOrigin = yield* Ref.get(thread.linkOrigin);
      return {
        ...liveThreadShell(threadId, { runtimeMode: "full-access" }),
        projectId: boxProject,
        ...(linkOrigin === null ? {} : { linkOrigin }),
      };
    });
  const runOf = (status: OrchestrationV2Run["status"]) =>
    ({
      id: runId,
      threadId: ThreadId.make("thread:box"),
      ordinal: 1,
      status,
      modelSelection,
      activeAttemptId: "attempt:box",
      requestedAt: DateTime.makeUnsafe(0),
      startedAt: DateTime.makeUnsafe(0),
      completedAt: ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(
        status,
      )
        ? DateTime.makeUnsafe(1_000)
        : null,
    }) as unknown as OrchestrationV2Run;
  const projectionOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const shell = yield* shellOf(threadId);
      const status = yield* Ref.get(thread.status);
      const runless = yield* Ref.get(thread.runless);
      const laterRun = yield* Ref.get(thread.laterRun);
      const queuedRun = yield* Ref.get(thread.queuedRun);
      const model = yield* Ref.get(thread.executedModel);
      return shell === null
        ? (null as never)
        : {
            ...idleThreadProjection(shell),
            runs: [
              ...(runless ? [] : [runOf(status)]),
              ...[laterRun, queuedRun].filter((run) => run !== null),
            ],
            providerTurns: (model === null
              ? []
              : [{ runAttemptId: "attempt:box", ordinal: 1, model }]) as never,
          };
    });
  // One record per command id, as its receipt replays a repeat.
  const recordStop = (commandId: string, kind: "interrupt" | "thread.stop" | "delegated-tasks") =>
    Effect.gen(function* () {
      if (interrupts.has(`${kind}:${commandId}`)) return;
      interrupts.add(`${kind}:${commandId}`);
      yield* Ref.update(thread.stops, (seen) => [...seen, kind]);
      if (kind !== "delegated-tasks") {
        yield* Ref.update(thread.interrupted, (count) => count + 1);
        yield* Deferred.succeed(thread.interruptedOnce, undefined);
      }
    });
  // The box's own database keeps the receipts of sends its link makes, as its orchestrator does.
  const layerBoxThreads = Layer.unwrap(
    Effect.map(SqlClient.SqlClient, (sql) => boxThreadsWith(acceptingSendReceipts(sql))),
  );
  const boxThreadsWith = (receipts: ReturnType<typeof acceptingSendReceipts>) =>
    Layer.mock(ThreadManagement.ThreadManagementService)({
      remoteSendReceipts: receipts.remoteSendReceipts,
      getThreadShell: shellOf,
      getProjectThreadRecords: (input, _records, filter) =>
        Effect.gen(function* () {
          const projection = yield* projectionOf(input.threadId);
          if (filter?.latestRunLimit !== undefined && (yield* Ref.get(thread.omitRunFromReads)))
            return { ...projection, runs: [] };
          return projection;
        }),
      getThreadRecords: (threadId) => projectionOf(threadId),
      getRunCount: (threadId) =>
        projectionOf(threadId).pipe(Effect.map((projection) => projection.runs.length)),
      waitForThread: (input) =>
        Effect.gen(function* () {
          yield* Ref.update(thread.waitedFor, (seen) => [...seen, input.runId]);
          yield* Deferred.succeed(thread.waitStarted, undefined);
          // A thread with no run has nothing to wait for.
          if (yield* Ref.get(thread.runless)) {
            return { threadId: input.threadId, run: null, timedOut: false };
          }
          if (yield* Ref.get(thread.gone)) {
            return yield* new ThreadManagement.ThreadManagementThreadNotFoundError({
              projectId: boxProject,
              threadId: input.threadId,
            });
          }
          // The queued run's own task stays open while the follow-up ahead of it settles.
          if (input.runId === boxQueuedRunId) return yield* Effect.never;
          if (input.runId === boxLaterRunId) {
            const laterDone = yield* Deferred.await(thread.laterFinished).pipe(
              Effect.timeoutOption(input.timeoutMs),
            );
            // Settled, the thread's answer is the run queued behind it, once there is one.
            const hasNestedWork =
              Option.isSome(laterDone) &&
              input.untilDelegatedWorkSettled === true &&
              (yield* Ref.get(thread.nested));
            if (hasNestedWork) {
              yield* Deferred.succeed(thread.nestedWaiting, undefined);
              const settled = yield* Deferred.await(thread.nestedSettled).pipe(
                Effect.timeoutOption(input.timeoutMs),
              );
              return {
                threadId: input.threadId,
                run: { id: boxLaterRunId, status: "completed" } as OrchestrationV2Run,
                timedOut: Option.isNone(settled),
                ...(Option.isSome(settled)
                  ? {
                      resultRun: { id: boxQueuedRunId, status: "completed" } as OrchestrationV2Run,
                      resultForRunId: input.delegatedResultForRunId,
                    }
                  : {}),
              };
            }
            const queued =
              Option.isSome(laterDone) &&
              input.untilDelegatedWorkSettled === true &&
              (yield* Ref.get(thread.queuedReply)) !== null;
            // A restarted run is reported as its continuation, as the box follows the chain.
            const restarted = (yield* Ref.get(thread.restart))?.of;
            const latest = (runId: RunId) => (runId === restarted ? continuationOf(runId) : runId);
            return {
              threadId: input.threadId,
              run: {
                id: latest(boxLaterRunId),
                status: Option.isSome(laterDone) ? "completed" : "running",
              } as OrchestrationV2Run,
              timedOut: Option.isNone(laterDone),
              ...(queued
                ? {
                    resultRun: {
                      id: latest(boxQueuedRunId),
                      status: "completed",
                    } as OrchestrationV2Run,
                  }
                : {}),
            };
          }
          const done = yield* Deferred.await(thread.finished).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          // Only a waiter that asks waits past the run for the thread's own task.
          if (
            Option.isSome(done) &&
            input.untilDelegatedWorkSettled === true &&
            (yield* Ref.get(thread.nested))
          ) {
            yield* Deferred.succeed(thread.nestedWaiting, undefined);
            const settled = yield* Deferred.await(thread.nestedSettled).pipe(
              Effect.timeoutOption(input.timeoutMs),
            );
            return {
              threadId: input.threadId,
              run: { id: runId, status: yield* Ref.get(thread.status) } as OrchestrationV2Run,
              timedOut: Option.isNone(settled),
              ...(Option.isSome(settled)
                ? {
                    resultRun: { id: boxLaterRunId, status: "completed" } as OrchestrationV2Run,
                    resultForRunId: input.delegatedResultForRunId,
                  }
                : {}),
            };
          }
          // Unpinned, a wait reports the latest run: a later one once there is one.
          const later = input.runId === undefined && (yield* Ref.get(thread.laterReply)) !== null;
          return {
            threadId: input.threadId,
            run: {
              id: later ? boxLaterRunId : runId,
              status: later ? "completed" : yield* Ref.get(thread.status),
            } as OrchestrationV2Run,
            timedOut: Option.isNone(done),
          };
        }).pipe(
          Effect.map((result) => ({
            ...result,
            ...(input.delegatedResultForRunId === undefined
              ? {}
              : { blockingQuestions: { requests: [], resumeToken: "[]" } }),
          })),
        ),
      getTimelinePage: (threadId, options) =>
        Effect.gen(function* () {
          if (options.afterPosition === 299 && options.itemId === undefined) {
            yield* Ref.getAndSet(thread.beforeTail, Effect.void).pipe(Effect.flatten);
          }
          if (
            (yield* Ref.get(thread.holdRead)) ||
            (options.itemId !== undefined && (yield* Ref.get(thread.holdRefill)))
          ) {
            yield* Deferred.succeed(thread.readStarted, undefined);
            yield* Deferred.await(thread.releaseRead);
          }
          const reply = yield* Ref.get(thread.reply);
          const later = yield* Ref.get(thread.laterReply);
          const queued = yield* Ref.get(thread.queuedReply);
          const error = yield* Ref.get(thread.error);
          const laterError = yield* Ref.get(thread.laterError);
          const restart = yield* Ref.get(thread.restart);
          const timeline = (yield* Ref.get(thread.timeline)) ?? [
            ...(reply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:reply"),
                    runId,
                    text: reply,
                    type: "assistant_message",
                  },
                ]),
            ...(error === null
              ? []
              : [{ id: TurnItemId.make("item:error"), runId, text: error, type: "error" }]),
            ...(later === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:later-reply"),
                    runId: boxLaterRunId,
                    text: later,
                    type: "assistant_message",
                  },
                ]),
            ...(laterError === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:later-error"),
                    runId: boxLaterRunId,
                    text: laterError,
                    type: "error",
                  },
                ]),
            ...(queued === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:queued-reply"),
                    runId: boxQueuedRunId,
                    text: queued,
                    type: "assistant_message",
                  },
                ]),
            ...(restart === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:restarted-reply"),
                    runId: continuationOf(restart.of),
                    text: restart.reply,
                    type: "assistant_message",
                  },
                ]),
          ];
          // Position 0 is the task prompt. The fixture supplies the items that follow it.
          const replies = timeline.map((entry, index) => ({ ...entry, position: index + 1 }));
          const visible =
            options.itemId === undefined
              ? replies.filter(
                  (entry) => options.view === "activity" || entry.type === "assistant_message",
                )
              : replies.filter((entry) => entry.id === options.itemId);
          const after = options.afterPosition ?? -1;
          const before = options.beforePosition ?? Number.POSITIVE_INFINITY;
          const matching =
            options.itemId === undefined
              ? visible.filter((entry) => entry.position > after && entry.position < before)
              : visible;
          const limit = Math.min(options.limit, yield* Ref.get(thread.pageSize));
          const page =
            options.beforePosition === undefined
              ? matching.slice(0, limit)
              : matching.slice(Math.max(0, matching.length - limit));
          const firstPosition = page[0]?.position ?? options.beforePosition ?? after + 1;
          return {
            items: page.map(({ id, runId: itemRunId, text, position, type }) => ({
              position,
              visibility: "local" as const,
              sourceThreadId: threadId,
              sourceItemId: id,
              item: {
                id,
                threadId,
                runId: itemRunId,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "completed" as const,
                title: null,
                startedAt: DateTime.makeUnsafe(0),
                completedAt: DateTime.makeUnsafe(0),
                updatedAt: DateTime.makeUnsafe(0),
                ...(type === "error"
                  ? { type, failure: { message: text } }
                  : {
                      type: "assistant_message" as const,
                      messageId: MessageId.make(`message:${id}`),
                      text,
                      streaming: false,
                    }),
              } as never,
            })),
            totalItems: replies.length + 1,
            hasMore:
              options.itemId === undefined &&
              (options.beforePosition === undefined
                ? matching.length > page.length
                : (visible.at(-1)?.position ?? -1) >= before),
            hasEarlier:
              options.itemId === undefined &&
              (visible[0]?.position ?? Number.POSITIVE_INFINITY) < firstPosition,
          };
        }),
      interruptThread: (input) =>
        recordStop(input.commandId, "interrupt").pipe(
          Effect.as({ type: "interrupt_requested", run: runOf("running") } as never),
        ),
      dispatch: (command) =>
        command.type === "thread.stop"
          ? recordStop(command.commandId, "thread.stop").pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  if (!(yield* Ref.getAndSet(thread.holdFirstStop, false))) return;
                  yield* Deferred.succeed(thread.stopStarted, undefined);
                  yield* Deferred.await(thread.releaseStop);
                }),
              ),
              Effect.as({ sequence: 0, storedEvents: [] } as never),
            )
          : Effect.die(`The box does not expect ${command.type}`),
      stopDelegatedTasks: (input) => recordStop(input.commandId, "delegated-tasks"),
      sendToThread: (input) =>
        Effect.gen(function* () {
          const shell = yield* shellOf(input.threadId);
          if (shell === null) return yield* Effect.die(`The box has no thread ${input.threadId}`);
          const accepted =
            input.mode === "queue"
              ? { runId: boxQueuedRunId, status: "queued" as const, delivery: "queued" as const }
              : { runId: boxLaterRunId, status: "running" as const, delivery: "started" as const };
          const result = yield* receipts.accept(
            shell.createdAt,
            accepted,
            Ref.update(thread.sent, (seen) => [...seen, input.text]).pipe(
              Effect.andThen(
                Ref.set(input.mode === "queue" ? thread.queuedRun : thread.laterRun, {
                  ...runOf(accepted.status),
                  id: accepted.runId,
                  threadId: input.threadId,
                  ordinal: input.mode === "queue" ? 3 : 2,
                }),
              ),
            ),
          );
          return {
            run: { id: result.runId, status: result.status },
            delivery: result.delivery,
          } as never;
        }),
    });
  const layerBoxLaunches = Layer.mock(ThreadLaunch.ThreadLaunchService)({
    checkWorktreeBase: () => Effect.void,
    launch: (input) =>
      Ref.get(thread.runless).pipe(
        Effect.tap(() => Ref.update(thread.launchCalls, (calls) => [...calls, input])),
        Effect.flatMap((runless) =>
          Ref.set(thread.launched, input.threadId!).pipe(
            Effect.andThen(Ref.set(thread.linkOrigin, input.linkOrigin ?? null)),
            Effect.andThen(Ref.set(thread.delegatedFrom, input.delegatedFrom ?? null)),
            Effect.andThen(Ref.set(thread.message, input.initialMessage?.text ?? null)),
            Effect.andThen(
              Ref.set(thread.launchedWith, {
                modelSelection: input.modelSelection,
                runtimeMode: input.runtimeMode,
                interactionMode: input.interactionMode,
                workspaceStrategy: input.workspaceStrategy,
              }),
            ),
            Effect.andThen(Effect.flatten(Ref.get(thread.afterLaunch))),
            Effect.as({
              threadId: input.threadId,
              projection: {
                thread: {
                  id: input.threadId,
                  projectId: input.projectId,
                  title: input.title,
                  modelSelection: input.modelSelection,
                },
                runs:
                  input.initialMessage?.messageId && !runless
                    ? [
                        {
                          id: runId,
                          status: "running",
                          userMessageId: input.initialMessage.messageId,
                        },
                      ]
                    : [],
              },
              resumed: false,
            } as unknown as ThreadLaunch.ThreadLaunchResult),
          ),
        ),
      ),
  });
  // The box has a synthetic executor. Only the bound run and its exact receipt
  // can reach it through this peer tool. The real writer is tested in ThreadStop.
  const layerScopedStop = McpHttpServer.toolkitRegistration(
    ScopedTaskStop.toolkit,
    Access.toLayer(ScopedTaskStop.toolkit, {
      t3_delegated_task_stop: Access.writesThreads(
        ({ threadId }) => [threadId],
        (input) =>
          Effect.gen(function* () {
            const projection = yield* projectionOf(input.threadId);
            if (
              (yield* Ref.get(thread.gone)) ||
              !projection?.runs.some(({ id }) => id === input.originalRunId)
            )
              return yield* new OrchestratorMcpFailure({
                code: "thread_not_found",
                message: "No bound run",
              });
            const commandId = JSON.stringify(input);
            yield* recordStop(commandId, "thread.stop");
            if (yield* Ref.getAndSet(thread.holdFirstStop, false)) {
              yield* Deferred.succeed(thread.stopStarted, undefined);
              yield* Deferred.await(thread.releaseStop);
            }
            yield* recordStop(commandId, "delegated-tasks");
            return {
              state: "accepted",
              threadId: input.threadId,
              originalRunId: input.originalRunId,
              taskId: input.taskId,
              generation: input.generation,
            } as const;
          }),
      ),
    }),
  );
  const layerLaunchCancellation = McpHttpServer.toolkitRegistration(
    LaunchCancellation.toolkit,
    Access.toLayer(LaunchCancellation.toolkit, {
      t3_delegated_launch_lookup: Access.reads(({ projectId }) =>
        Effect.gen(function* () {
          const threadId = yield* Ref.get(thread.launched);
          const evidence = yield* Ref.get(thread.launchLookupEvidence);
          return {
            state: threadId === null || evidence === "ambiguous" ? "unknown" : "created",
            projectId,
            threadId,
            runId:
              threadId !== null && evidence === "original" && !(yield* Ref.get(thread.runless))
                ? runId
                : null,
          } as const;
        }),
      ),
      t3_delegated_launch_cancel: Access.writes(
        ({ projectId }) =>
          Effect.gen(function* () {
            const threadId = yield* Ref.get(thread.launched);
            if (threadId !== null && !(yield* Ref.get(thread.runless)))
              return { state: "started", projectId, threadId, runId } as const;
            return { state: "unknown", projectId } as const;
          }),
        { linkedCallers: "allowed" },
      ),
    }),
  ).pipe(
    Layer.provide(
      Layer.mock(AdmissionIntake.RemoteAdmissionIntake)({
        isLiveClaim: () => false,
        register: () => undefined,
      }),
    ),
  );
  return Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerProjectRegistration,
    layerScopedStop,
    layerLaunchCancellation,
  )
    .pipe(
      Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(layerBoxThreads),
      Layer.provide(
        Layer.merge(
          Layer.mock(ThreadImportService.ThreadImportService)({}),
          Layer.mock(ThreadSearch.ThreadSearch)({}),
        ),
      ),
      Layer.provide(layerBoxLaunches),
      Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
      Layer.provide(
        Layer.mergeAll(
          // The box's own database, for its toolkits' continuity, task, goal and launch state.
          CommandReceiptStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
          // No orchestrator runs on the box; its threads are this fixture's, so neither is reached.
          Layer.mock(EventSink.EventSinkV2)({
            supersededTerminalTrace: SupersededTerminalTrace.make(),
          }),
          Layer.mock(Orchestrator.OrchestratorV2)(boxOrchestratorPorts),
        ),
      ),
      Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
      Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
      Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
      Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
      Layer.provide(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/p" }),
      ),
      Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
      Layer.provide(Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({})),
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-remote-delegation-box-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([boxClaude]),
        }),
      ),
      Layer.provide(
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([boxClaude.instanceId]),
        }),
      ),
      Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
      Layer.provide(
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeed(
              Option.fromUndefinedOr(boxProjects.find((project) => project.id === id)),
            ),
          // More than a page, so finding the project with this repository pages.
          listPage: ({ cursor, limit }) =>
            Effect.succeed({
              projects: boxProjects.slice(cursor, cursor + limit),
              nextCursor: cursor + limit < boxProjects.length ? cursor + limit : null,
            }),
        }),
      ),
      Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    )
    .pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(DocumentText.layer),
      Layer.provide(NodeServices.layer),
    );
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "remote-delegation", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "remote-delegation", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** The box's only provider: a Claude instance, under its own id. */
const boxClaude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude-box"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-13T00:00:00.000Z",
  models: [
    { slug: "claude-sonnet-4-6", name: "Claude Sonnet", isCustom: false, capabilities: null },
    {
      slug: "claude-opus-5-5",
      name: "Claude Opus",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          { id: "fastMode", label: "Fast", type: "boolean" },
          { id: "ultracode", label: "Ultracode", type: "boolean" },
        ],
      },
    },
  ],
  slashCommands: [],
  skills: [],
};

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapter["Service"];

/**
 * The laptop: a real orchestrator (in-memory SQLite) whose parent thread has
 * a live run, the real orchestrator toolkit, and RemoteDelegation. Built in
 * its own scope so a test can tear it down and build it again on the same
 * database, as a restart does.
 */
const makeLaptop = (
  database: Context.Context<SqlClient.SqlClient>,
  offers: SubscriptionRef.SubscriptionRef<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >,
  /** The laptop's links from before a restart, which keep their sessions there. */
  kept?: Context.Context<Layer.Success<ReturnType<typeof layerLinkingEnvironment>>>,
  observeStopFailure?: (error: OrchestratorMcpFailure) => Effect.Effect<void>,
  transformObservation?: (
    read: OrchestratorMcpThreadReadResult,
  ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>,
  transformWait?: (
    wait: Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>,
    input: OrchestratorMcpThreadWaitInput,
  ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>,
  observeForwardedCall?: (toolName: string) => void,
  observeStopCall?: (input: ScopedStopInput) => void,
  recoveryHooks?: {
    readonly openTasks?: (
      scan: ProjectionStore.ProjectionStoreV2["Service"]["getOpenRemoteDelegatedTasks"],
    ) => ProjectionStore.ProjectionStoreV2["Service"]["getOpenRemoteDelegatedTasks"];
    readonly domainEvents?: (
      events: ThreadManagement.ThreadManagementService["Service"]["streamDomainEvents"],
    ) => ThreadManagement.ThreadManagementService["Service"]["streamDomainEvents"];
    readonly read?: (
      read: OrchestratorMcpThreadReadResult,
    ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>;
    readonly afterScopedStop?: Effect.Effect<void>;
    /** Runs as each follow attempt here starts, on its follower's fiber. */
    readonly beforeFollow?: Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
    readonly onReconciliationHold?: Effect.Effect<void>;
  },
) =>
  Effect.gen(function* () {
    const linking = kept ?? (yield* layerLinkingEnvironment(laptop).pipe(Layer.build));
    const layerDatabase = Layer.succeedContext(database);
    const layerOrchestrator = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "remote-delegation-laptop" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          databaseLayer: layerDatabase,
          runEffectWorker: false,
          mcpSessionRegistryLayer: Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            lookupByCredentialId: (credentialId) =>
              Effect.succeed(
                credentialId === parentScope.requestNamespace ? parentScope : undefined,
              ),
          }),
          isMcpCallerAttached: (input) =>
            Effect.succeed(
              input.threadId === parentThreadId &&
                input.providerSessionId === parentSessionId &&
                input.providerInstanceId === parentScope.thread.providerInstanceId &&
                input.mcpCredentialId === parentScope.requestNamespace,
            ),
        },
      ),
    ).pipe(
      Layer.provide(
        Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: (request) => SubscriptionRef.update(offers, (seen) => [...seen, request]),
          take: Effect.never,
        }),
      ),
    );
    const layerThreads = ThreadManagement.layer.pipe(
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    );
    const layerForwarding =
      observeStopFailure === undefined &&
      transformObservation === undefined &&
      transformWait === undefined &&
      observeForwardedCall === undefined &&
      observeStopCall === undefined &&
      recoveryHooks?.read === undefined &&
      recoveryHooks?.afterScopedStop === undefined
        ? PeerForwarding.layer
        : Layer.effect(
            PeerForwarding.PeerForwarding,
            Effect.gen(function* () {
              const forwarding = yield* PeerForwarding.PeerForwarding;
              const call: typeof forwarding.call = (scope, tool, environmentId, input, options) => {
                observeForwardedCall?.(tool.name);
                const forwarded = forwarding.call(scope, tool, environmentId, input, options);
                if (tool.name !== "t3_delegated_task_stop") return forwarded;
                observeStopCall?.(input as ScopedStopInput);
                return forwarded.pipe(
                  Effect.tap(() => recoveryHooks?.afterScopedStop ?? Effect.void),
                  Effect.tapError(observeStopFailure ?? (() => Effect.void)),
                );
              };
              return {
                ...forwarding,
                call,
                waitForThread: (...args: Parameters<typeof forwarding.waitForThread>) => {
                  const wait = forwarding.waitForThread(...args);
                  return transformWait === undefined ? wait : transformWait(wait, args[2]);
                },
                readThread: (...args: Parameters<typeof forwarding.readThread>) =>
                  forwarding.readThread(...args).pipe(
                    Effect.flatMap((read) => recoveryHooks?.read?.(read) ?? Effect.succeed(read)),
                    Effect.filterOrElse(
                      () =>
                        args[2].childProgressForRunId === undefined ||
                        transformObservation === undefined,
                      (read) =>
                        transformObservation === undefined
                          ? Effect.succeed(read)
                          : transformObservation(read),
                    ),
                  ),
              };
            }),
          ).pipe(Layer.provide(PeerForwarding.layer));
    const layerHere = McpHttpServer.layerOrchestratorToolkit.pipe(
      // Its continuity, task, goal and dependency stores read this orchestrator's threads.
      Layer.provide(layerDatabase),
      Layer.provideMerge(InProcessMcp.layerInProcessMcpServer),
      Layer.provideMerge(
        RemoteDelegation.layer.pipe(
          Layer.provide(
            Layer.merge(
              Layer.effect(
                ThreadManagement.ThreadManagementService,
                Effect.gen(function* () {
                  const threads = yield* ThreadManagement.ThreadManagementService;
                  const beforeFollow = recoveryHooks?.beforeFollow ?? Effect.void;
                  return {
                    ...threads,
                    dispatch: (command) =>
                      threads
                        .dispatch(command)
                        .pipe(
                          Effect.tap(() =>
                            command.type === "delegated_task.remote.hold" &&
                            command.commandId.endsWith(":reconciliation-hold")
                              ? (recoveryHooks?.onReconciliationHold ?? Effect.void)
                              : Effect.void,
                          ),
                        ),
                    getThreadEventSequence: (threadId: ThreadId) =>
                      beforeFollow.pipe(Effect.andThen(threads.getThreadEventSequence(threadId))),
                    streamDomainEvents:
                      recoveryHooks?.domainEvents?.(threads.streamDomainEvents) ??
                      threads.streamDomainEvents,
                  };
                }),
              ),
              Layer.effect(
                ProjectionStore.ProjectionStoreV2,
                Effect.gen(function* () {
                  const projections = yield* ProjectionStore.ProjectionStoreV2;
                  return {
                    ...projections,
                    getOpenRemoteDelegatedTasks:
                      recoveryHooks?.openTasks?.(projections.getOpenRemoteDelegatedTasks) ??
                      projections.getOpenRemoteDelegatedTasks,
                  };
                }),
              ),
            ).pipe(Layer.provide(layerThreads)),
          ),
          Layer.provideMerge(layerForwarding),
          // As the server wires them: delegation and forwarded follow-ups reserve inside this
          // orchestrator's own command transaction, so their intents keep its database, and
          // the one owner reference memoizes for both.
          Layer.provide(CoreFollowUpOwner.layer),
          Layer.provide(layerDatabase),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              // A cold enrichment cache: the project itself reports no identity yet.
              getById: () =>
                Effect.succeedSome({
                  workspaceRoot: "/home/me/app",
                  repositoryIdentity: null,
                } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
              resolve: (cwd) =>
                Effect.succeed(
                  cwd === "/home/me/app"
                    ? ({ canonicalKey: "github.com/acme/app" } as RepositoryIdentity)
                    : null,
                ),
            }),
          ),
        ),
      ),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
      Layer.provide(
        Layer.merge(
          Layer.mock(ThreadImportService.ThreadImportService)({}),
          Layer.merge(
            Layer.mock(ThreadHandoff.ThreadHandoff)({}),
            Layer.mock(HandoffImport.HandoffImport)({}),
          ),
        ),
      ),
      Layer.provide(NodeCrypto.layer),
      Layer.provideMerge(layerThreads),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      ),
      Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
      Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
      Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
      Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
      Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
      Layer.provide(Layer.mock(ThreadLaunch.ThreadLaunchService)({})),
      Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
      Layer.provide(DocumentText.layer.pipe(Layer.provide(NodeServices.layer))),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    const server = Context.get(here, McpServer.McpServer);
    return {
      intents: yield* DelegationIntents.make.pipe(Effect.provide(database)),
      links: Context.get(linking, PeerLinks.PeerLinks),
      settings: Context.get(linking, ServerSettings.ServerSettingsService),
      orchestrator: Context.get(here, Orchestrator.OrchestratorV2),
      remote: Context.get(here, RemoteDelegation.RemoteDelegation),
      threads: Context.get(here, ThreadManagement.ThreadManagementService),
      projections: Context.get(here, ProjectionStore.ProjectionStoreV2),
      sink: Context.get(here, EventSink.EventSinkV2),
      call: (name: string, args: Record<string, unknown>, scope = parentScope) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          ),
    };
  });

const parentThreadId = ThreadId.make("thread:laptop-parent");
const parentRunId = RunId.make("run:laptop-parent");
const parentRootNode = NodeId.make("node:laptop-parent:root");
const parentSessionId = ProviderSessionId.make("native-session:laptop-parent");
const parentScope: McpInvocationContext.McpThreadInvocationScope = {
  environmentId: laptop.environmentId,
  requestNamespace: "provider-session:laptop-parent",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:laptop-parent",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const makeParentRegistry = McpSessionRegistry.layer.pipe(
  Layer.provide(NodeCrypto.layer),
  Layer.provide(
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(laptop.environmentId),
      getDescriptor: Effect.die("The fixture only needs the environment ID"),
    }),
  ),
  Layer.provideMerge(NodeHttpServer.layerTest),
);
const issueParentScope = Effect.fn("test.issueParentScope")(function* () {
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const { config } = yield* registry.issue({
    threadId: parentThreadId,
    providerInstanceId: instanceId,
  });
  const scope = yield* registry.resolve(config.authorizationHeader.slice("Bearer ".length));
  expect(scope?.registryIssued).toBe(true);
  return scope!;
});

/** The laptop's parent thread, mid-turn when its agent delegates. */
const seedParent = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  parentModelSelection: ModelSelection = modelSelection,
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make("provider-thread:laptop-parent");
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:laptop"),
      title: "Laptop parent",
      modelSelection: parentModelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* laptopEnv.sink.write({
      commandId: CommandId.make("command:seed:laptop-parent"),
      events: [
        {
          id: EventId.make("event:seed-provider-thread:laptop-parent"),
          type: "provider-thread.updated",
          threadId: parentThreadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: parentSessionId,
            appThreadId: parentThreadId,
            ownerNodeId: parentRootNode,
            nativeThreadRef: { driver, nativeId: "native:laptop-parent", strength: "strong" },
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
          id: EventId.make("event:seed-node:laptop-parent"),
          type: "node.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRootNode,
            threadId: parentThreadId,
            runId: parentRunId,
            parentNodeId: null,
            rootNodeId: parentRootNode,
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
          id: EventId.make("event:seed-run:laptop-parent"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRunId,
            threadId: parentThreadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection: parentModelSelection,
            providerThreadId,
            userMessageId: MessageId.make("message:seed-user:laptop-parent"),
            rootNodeId: parentRootNode,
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
  });

const delegateToBox = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  scope = parentScope,
) =>
  laptopEnv
    .call(
      "delegate_task",
      {
        task: "Run the full suite on the box.",
        target: {
          environmentId: box.environmentId,
          providerInstanceId: instanceId,
          model: "gpt-5.4",
        },
        mode: "async",
        clientRequestId: "suite-on-box",
      },
      scope,
    )
    .pipe(
      Effect.map((result) => {
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        return result.structuredContent as {
          taskId: NodeId;
          status: string;
          childThreadId: null;
          remoteChild: { environmentId: string; threadId: ThreadId; label: string };
          link?: string;
        };
      }),
    );

/** Waits until the task here has the result its thread there ended with. */
const taskResult = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, taskId: NodeId) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.result !== null,
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

const captureThreadReads = (nativeFetch: typeof globalThis.fetch) => {
  const reads: Array<OrchestratorMcpThreadReadInput> = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
    if (body?.startsWith("{")) {
      const rpc: {
        method?: string;
        params?: { name?: string; arguments?: OrchestratorMcpThreadReadInput };
      } = JSON.parse(body);
      if (
        rpc.method === "tools/call" &&
        rpc.params?.name === "t3_thread_read" &&
        rpc.params.arguments !== undefined
      ) {
        reads.push(rpc.params.arguments);
      }
    }
    return nativeFetch(input, init);
  };
  return { reads, fetch };
};

it.effect("a task delegated to the box wakes the laptop's parent when it ends there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      expect(delegated).toMatchObject({
        status: "running",
        childThreadId: null,
        remoteChild: { environmentId: box.environmentId, label: "Box" },
      });
      // The box launched it in the project with the same repository.
      expect(yield* Ref.get(thread.launched)).toBe(delegated.remoteChild.threadId);
      // Its link opens the thread there, so the parent can mention it like any other.
      expect(delegated.link).toBe(
        `[Laptop parent](t3-thread://v2/${box.environmentId}/${delegated.remoteChild.threadId})`,
      );
      // ...naming the parent here, so the thread there links back to it.
      expect(yield* Ref.get(thread.delegatedFrom)).toEqual({
        environmentId: laptop.environmentId,
        threadId: parentThreadId,
        title: "Laptop parent",
      });
      // A retry with the same key launches nothing new and records nothing new.
      const retried = yield* delegateToBox(a);
      expect(retried.taskId).toBe(delegated.taskId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);

      // Its provider there has not started the turn yet.
      yield* Ref.set(thread.status, "starting");
      const starting = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(starting.structuredContent).toMatchObject({
        status: "starting",
        workState: "working",
      });
      yield* Ref.set(thread.status, "running");

      const historyReads: Array<string> = [];
      const historyTracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /\bSELECT\s+payload_json\s+FROM orchestration_v2_projection_(?:runs|context_transfers)\b/i.test(
                query,
              )
            ) {
              historyReads.push(query);
            }
          };
          return span;
        },
      });
      const running = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(historyTracer));
      expect(running.structuredContent).toMatchObject({
        taskId: delegated.taskId,
        childThreadId: null,
        remoteChild: delegated.remoteChild,
        status: "running",
        workState: "working",
        summary: null,
        hasPendingQuestion: false,
        pendingApproval: null,
      });
      // A running task there needs its local row, not the parent's run or transfer history.
      expect(historyReads).toEqual([]);

      yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "All 412 tests pass on the box." });
      // The parent's live run claims the result, as for a child here.
      const parentRun = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.find(
        (run) => run.id === parentRunId,
      );
      expect(parentRun?.delegatedCompletion?.delivery?.taskIds).toEqual([delegated.taskId]);
      // The wake is offered after the result commits, so the result can be seen first.
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);

      const delivery = parentRun?.delegatedCompletion?.delivery;
      if (delivery == null)
        return yield* Effect.die("The exact completion delivery was not captured");
      const digester = yield* Digest.Digest.pipe(Effect.provide(NodeCrypto.layer));
      expect(delivery.taskIds).toEqual([delegated.taskId]);
      const messageReads: Array<string> = [];
      const queryLedger: Array<{
        query: string;
        digest: string;
        parameters: ReadonlyArray<unknown>;
        ancestry: string[];
      }> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /SELECT[\s\S]*FROM orchestration_v2_projection_messages/i.test(query)
            ) {
              messageReads.push(query);
            }
          };
          return span;
        },
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId }).pipe(
        Effect.withTracer(tracer),
        Effect.provideService(SqlStatement.CurrentTransformer, (statement, _sql, _fiber, span) =>
          Effect.gen(function* () {
            const [query, parameters] = statement.compile();
            if (/SELECT[\s\S]*FROM orchestration_v2_projection_messages/i.test(query)) {
              const ancestry: string[] = [];
              let parent = Option.getOrUndefined(span.parent);
              while (parent?._tag === "Span") {
                ancestry.push(parent.name);
                parent = Option.getOrUndefined(parent.parent);
              }
              queryLedger.push({
                query,
                digest: yield* digester.digestHex(Digest.sha256, new TextEncoder().encode(query)),
                parameters,
                ancestry,
              });
            }
            return statement;
          }),
        ),
      );
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        summary: "All 412 tests pass on the box.",
        latestTerminalStatus: "completed",
        latestTerminalSummary: null,
      });
      // Three thin Shell lookups revalidate the caller; one payload lookup validates this delivery.
      // Reviewed raw-SQL hashes are independent of the builder and every observed query. The shell
      // hash follows upstream's Shell query: its scheduled-task filter, secret-request read and
      // quiet scheduled-run detection.
      const shellDigest = "b027a65dd357983954e1c686ddbf216b624e1c32990f752209b168dc65108ee6";
      const payloadDigest = "d4a13a6526b48adeb6863f36f7d3cb010b032dd94f39902d9b063bc60a03ded8";
      const shellParameters = [
        "/compact",
        "/compact",
        "/compact",
        "/compact",
        "/compact",
        "/compact",
        "/compact",
        "/compact",
        parentThreadId,
      ];
      expect(messageReads).toHaveLength(4);
      expect(messageReads.filter((query) => !/\bmessage_id\s+IN\b/i.test(query))).toHaveLength(3);
      expect(queryLedger.map(({ query: _query, ...entry }) => entry)).toEqual([
        {
          digest: shellDigest,
          parameters: shellParameters,
          ancestry: ["sql.transaction", "OrchestratorV2.getThreadShell", "mcp.loadCaller"],
        },
        {
          digest: shellDigest,
          parameters: shellParameters,
          ancestry: [
            "sql.transaction",
            "OrchestratorV2.getThreadShell",
            "mcp.loadCaller",
            "mcp.readCaller",
            "PeerForwarding.forward",
            "RemoteDelegation.observe",
            "OrchestratorMcpService.readRemoteTask",
            "OrchestratorMcpService.readTask",
            "OrchestratorMcpService.taskStatus",
          ],
        },
        {
          digest: shellDigest,
          parameters: shellParameters,
          ancestry: [
            "sql.transaction",
            "OrchestratorV2.getThreadShell",
            "mcp.loadCaller",
            "mcp.readCaller",
            "PeerForwarding.forward",
            "RemoteDelegation.lastReply",
            "RemoteDelegation.lastReply",
            "RemoteDelegation.observe",
            "OrchestratorMcpService.readRemoteTask",
            "OrchestratorMcpService.readTask",
            "OrchestratorMcpService.taskStatus",
          ],
        },
        {
          digest: payloadDigest,
          parameters: [
            parentThreadId,
            JSON.stringify([delivery.messageId]),
            JSON.stringify(["user"]),
          ],
          ancestry: [
            "ProjectionStore.readCanonicalProjection",
            "sql.transaction",
            "sql.transaction",
            "LegacyDecision.readThreadRecords",
            "LegacyDecision.getThreadRecords",
            "Orchestrator.dispatchDelegatedTaskCompletionDeliveryResolution",
            "orchestrationV2.dispatch.once",
            "orchestrationV2.dispatch.withReceipt",
            "OrchestratorV2.dispatch",
            "OrchestratorMcpService.readRemoteTask",
            "OrchestratorMcpService.readTask",
            "OrchestratorMcpService.taskStatus",
          ],
        },
      ]);
      expect(messageReads).toEqual(queryLedger.map((entry) => entry.query));
      const shellQueries = queryLedger.filter((entry) => entry.digest === shellDigest);
      expect(shellQueries).toHaveLength(3);
      expect(new Set(shellQueries.map((entry) => entry.query)).size).toBe(1);
      const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
        state: "acknowledged",
        observedByRunId: parentRunId,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["no active parent run"] as const)(
  "preserves remote observation guards with %s",
  (observer) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);

        yield* Ref.set(thread.reply, "Remote result remains available.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);
        yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );

        const parent = yield* a.projections.getThreadRecords(
          parentThreadId,
          ["runs", "subagents"],
          {
            subagentIds: [delegated.taskId],
          },
        );
        expect(parent.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
        const parentRun = parent.runs.find((run) => run.id === parentRunId);
        if (parentRun === undefined) return yield* Effect.die("The parent run was not seeded.");
        const now = yield* DateTime.now;
        const otherInstanceId = ProviderInstanceId.make("codex-other");
        const observingRun: OrchestrationV2Run =
          observer === "no active parent run"
            ? { ...parentRun, status: "completed", completedAt: now }
            : {
                id: RunId.make("run:laptop-other-provider"),
                threadId: parentThreadId,
                ordinal: parentRun.ordinal + 1,
                providerInstanceId: otherInstanceId,
                modelSelection: { instanceId: otherInstanceId, model: "gpt-5.4" },
                providerThreadId: null,
                userMessageId: MessageId.make("message:laptop-other-provider"),
                rootNodeId: null,
                activeAttemptId: null,
                status: "preparing",
                requestedAt: now,
                startedAt: null,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              };
        yield* a.sink.write({
          commandId: CommandId.make("command:change-remote-result-observer"),
          events: [
            {
              id: EventId.make("event:change-remote-result-observer"),
              type: "run.updated",
              threadId: parentThreadId,
              runId: observingRun.id,
              providerInstanceId: observingRun.providerInstanceId,
              occurredAt: now,
              payload: observingRun,
            },
          ],
        });

        const status = yield* a.call("task_status", { taskId: delegated.taskId });
        if (observer === "no active parent run") {
          expect(status.isError).toBe(true);
          expect(status.content).toEqual([
            {
              type: "text",
              text: JSON.stringify({
                _tag: "OrchestratorMcpFailure",
                code: "parent_not_active",
                message: "The calling provider no longer owns an active thread run.",
              }),
            },
          ]);
          const unacknowledged = yield* a.projections.getThreadRecords(
            parentThreadId,
            ["subagents"],
            { subagentIds: [delegated.taskId] },
          );
          expect(unacknowledged.subagents[0]?.result).toBe("Remote result remains available.");
          expect(unacknowledged.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
          return;
        }
        expect(status.isError, JSON.stringify(status.content)).not.toBe(true);
        expect(status.structuredContent).toMatchObject({
          status: "completed",
          summary: "Remote result remains available.",
        });
        const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
          subagentIds: [delegated.taskId],
        });
        expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
          state: "acknowledged",
          observedByRunId: parentRunId,
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const decodeOrchestratorMcpDelegateTaskResult = Schema.decodeUnknownEffect(
  OrchestratorMcpDelegateTaskResult,
);

it.effect("a task named only by environment inherits the parent's model, within the link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      // The parent runs with full access; the link allows less.
      yield* linkTo(a.links, b, "auto-accept-edits");
      // An explicit Standard must survive, or a Daybreak default there would replace it.
      const parentModelSelection = {
        ...modelSelection,
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "cyberAccessProgram", value: "standard" },
        ],
      };
      yield* seedParent(a, parentModelSelection);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      // The parent's model and options, and the link's modes rather than the parent's.
      expect(yield* Ref.get(thread.launchedWith)).toEqual({
        modelSelection: parentModelSelection,
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
      });

      // Asking for more than the link allows is still refused there.
      const broaderInput = {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
        runtimeMode: "full-access",
        clientRequestId: "broader",
      };
      const launchesBeforeRefusal = yield* Ref.get(thread.launchCalls);
      expect(launchesBeforeRefusal).toHaveLength(1);
      const broader = yield* a.call("delegate_task", broaderInput);
      expect(broader.isError, JSON.stringify(broader.content)).toBe(false);
      const refused = yield* decodeOrchestratorMcpDelegateTaskResult(broader.structuredContent);
      expect(refused).toMatchObject({
        status: "failed",
        childThreadId: null,
        summary: "Child runtime mode full-access is broader than parent mode auto-accept-edits.",
      });
      const deniedIntent = yield* a.intents.byTask(refused.taskId);
      expect(deniedIntent).toMatchObject({
        taskId: refused.taskId,
        status: "denied",
        launched: null,
        envelope: { environmentId: box.environmentId, request: { parentThreadId } },
      });
      const failedTask = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id === refused.taskId,
      );
      expect(failedTask).toMatchObject({
        id: refused.taskId,
        threadId: parentThreadId,
        status: "failed",
        childThreadId: null,
        result: "Child runtime mode full-access is broader than parent mode auto-accept-edits.",
      });
      expect(failedTask?.remoteChild).toBeUndefined();
      if (deniedIntent === undefined) return yield* Effect.die("Missing definitive refusal intent");
      const deniedCommand = CommandId.make(`${deniedIntent.commandId}:denied`);
      const terminalEvents = Array.from(
        yield* a.sink.readByCommandId({ commandId: deniedCommand }).pipe(Stream.runCollect),
      );
      expect(
        terminalEvents.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === refused.taskId &&
            stored.event.payload.status === "failed",
        ),
      ).toHaveLength(1);
      const replayed = yield* a.call("delegate_task", broaderInput);
      expect(replayed.isError, JSON.stringify(replayed.content)).toBe(false);
      expect(
        yield* decodeOrchestratorMcpDelegateTaskResult(replayed.structuredContent),
      ).toMatchObject({ taskId: refused.taskId, status: "failed", summary: refused.summary });
      expect(
        (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === refused.taskId,
        ),
      ).toEqual(failedTask);
      expect(
        Array.from(
          yield* a.sink.readByCommandId({ commandId: deniedCommand }).pipe(Stream.runCollect),
        ),
      ).toEqual(terminalEvents);
      expect(yield* Ref.get(thread.launchCalls)).toEqual(launchesBeforeRefusal);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { access: "auto-accept-edits", keepsMode: false },
  { access: "full-access", keepsMode: true },
] as const)(
  "a task inheriting over a $access link carries the parent's agent mode: $keepsMode",
  ({ access, keepsMode }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, access);
        const effort = { id: "reasoningEffort", value: "high" };
        const mode = { id: "_t3/session-mode", value: "yolo" };
        yield* seedParent(a, { ...modelSelection, options: [effort, mode] });

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId },
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        const expectedOptions = keepsMode ? [effort, mode] : [effort];
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection.options).toEqual(
          expectedOptions,
        );
        expect(result.structuredContent).toMatchObject({ options: expectedOptions });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task naming another driver launches and reports its remote instance and options", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: {
          environmentId: box.environmentId,
          driverKind: "claudeAgent",
          model: "claude-sonnet-4-6",
          options: { effort: "high" },
        },
      });
      expect(result.isError).toBe(false);
      const options = [{ id: "effort", value: "high" }];
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual({
        instanceId: boxClaude.instanceId,
        model: "claude-sonnet-4-6",
        options,
      });
      const delegated = yield* decodeOrchestratorMcpDelegateTaskResult(result.structuredContent);
      expect(delegated).toMatchObject({ providerInstanceId: boxClaude.instanceId, options });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.structuredContent).toMatchObject({ taskId: delegated.taskId, options });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a task's boolean options sent as text launch there as booleans; other text fails it there",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const target = {
          environmentId: box.environmentId,
          driverKind: "claudeAgent",
          model: "claude-opus-5-5",
        };

        const sent = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { ...target, options: { fastMode: "false", ultracode: "true" } },
        });
        expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual({
          instanceId: boxClaude.instanceId,
          model: "claude-opus-5-5",
          options: [
            { id: "fastMode", value: false },
            { id: "ultracode", value: true },
          ],
        });

        const launches = yield* Ref.get(thread.launchCalls);
        const other = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { ...target, options: { fastMode: "maybe" } },
          clientRequestId: "boolean-text",
        });
        expect(other.isError, JSON.stringify(other.content)).toBe(false);
        const refused = yield* decodeOrchestratorMcpDelegateTaskResult(other.structuredContent);
        expect(refused).toMatchObject({ status: "failed", childThreadId: null });
        expect(refused.summary).toContain("Option fastMode expects a boolean value.");
        expect(yield* Ref.get(thread.launchCalls)).toEqual(launches);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses mutually exclusive remote worktree options before reserving or launching", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const forwarded: string[] = [];
      const a = yield* makeLaptop(
        database,
        offers,
        undefined,
        undefined,
        undefined,
        undefined,
        (tool) => forwarded.push(tool),
      );
      yield* linkTo(a.links, b, "auto");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
        isolation: "worktree",
        workspaceStrategy: { type: "worktree" },
        clientRequestId: "exclusive-worktree-input",
      });
      expect(result.isError).toBe(true);
      const failureText = result.content.find((block) => block.type === "text")?.text;
      expect(JSON.parse(failureText ?? "null")).toMatchObject({
        _tag: "OrchestratorMcpFailure",
        code: "invalid_request",
        message: "Pass isolation or workspaceStrategy, not both.",
      });
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toEqual([]);
      expect(yield* a.intents.pending).toEqual([]);
      expect(
        yield* a.intents.get(
          CommandId.make(
            "command:mcp:provider-session%3Alaptop-parent:remote-delegate:exclusive-worktree-input",
          ),
        ),
      ).toBeUndefined();
      expect(forwarded).toEqual([]);
      expect(yield* Ref.get(thread.launchCalls)).toEqual([]);
      expect(yield* Ref.get(thread.launched)).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("follows an open task again after the laptop restarts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // The laptop before the restart delegates, then goes away.
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          return yield* delegateToBox(before);
        }),
      );
      // The task finishes on the box while the laptop is down.
      yield* Ref.set(thread.reply, "Finished while you were away.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);

      const after = yield* makeLaptop(database, offers, linking);
      yield* after.remote.start();
      const task = yield* taskResult(after, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "Finished while you were away." });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancel interrupts the box but a revoked link leaves the next task unresolved", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const releaseWait = yield* Deferred.make<void>();
      let holdWait = false;
      const a = yield* makeLaptop(database, offers, undefined, undefined, undefined, (wait) =>
        holdWait ? Deferred.await(releaseWait).pipe(Effect.andThen(wait)) : wait,
      ).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule));
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const cancelled = yield* delegateToBox(a);
      const cancel = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        reason: "Not needed",
      });
      expect(cancel.structuredContent).toEqual({
        taskId: cancelled.taskId,
        status: "cancel_requested",
      });
      // The worker owns the remote send after the cancellation receipt commits.
      yield* stoppedThere(a, cancelled.taskId, null);
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      expect(yield* taskResult(a, cancelled.taskId)).toMatchObject({ status: "cancelled" });

      // Cancelling again, once the result is in, still stops what came after it there.
      const again = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        clientRequestId: "cancel-again",
      });
      expect(again.structuredContent).toEqual({ taskId: cancelled.taskId, status: "cancelled" });
      yield* stoppedThere(a, cancelled.taskId, 1);
      expect(yield* Ref.get(thread.interrupted)).toBe(2);
      // ...and a retry of that cancel stops nothing new.
      yield* a.call("task_cancel", { taskId: cancelled.taskId, clientRequestId: "cancel-again" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);

      // Revoke before the next wait so the follower sees a real HTTP 401.
      holdWait = true;
      const revoked = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          clientRequestId: "second",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      const [session] = yield* b.linkedSessions;
      yield* b.auth.revokeSession(session!.sessionId);
      yield* Deferred.succeed(releaseWait, undefined);
      yield* Queue.take(retries.failed);
      const link = yield* a.links.get(box.environmentId).pipe(Effect.map(Option.getOrThrow));
      expect(link.lastError).toBe(
        "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
      );
      const pending = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id === revoked.taskId,
      );
      expect(pending?.result).toBeNull();
      expect(pending?.remoteChild?.stoppedThere).toBeUndefined();
      expect(yield* Ref.get(thread.interrupted)).toBe(2);
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([
        { parentThreadId, taskId: revoked.taskId },
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "each cancel key used before binding sends one Stop when retried after the parent credential is reissued",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const original = yield* issueParentScope();
        const accepted = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Ref.set(
          thread.afterLaunch,
          Deferred.succeed(accepted, undefined).pipe(Effect.andThen(Deferred.await(release))),
        );
        const launching = yield* delegateToBox(a, original).pipe(Effect.forkChild);
        yield* Deferred.await(accepted);
        const records = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
        const task = records.subagents.find((candidate) => candidate.driver === "remote")!;
        expect(task.remoteChild).toBeUndefined();
        const cancel = { taskId: task.id, clientRequestId: "original-unbound-cancel" };
        const first = yield* a.call("task_cancel", cancel, original);
        expect(first.structuredContent).toEqual({ taskId: task.id, status: "cancel_requested" });
        const second = { ...cancel, clientRequestId: "new-unbound-cancel" };
        expect((yield* a.call("task_cancel", second, original)).isError).toBe(true);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(launching);
        yield* stoppedThere(a, task.id, null);
        const reissued = yield* issueParentScope();
        expect(reissued.requestNamespace).not.toBe(original.requestNamespace);
        expect((yield* a.call("task_cancel", cancel, reissued)).structuredContent).toEqual(
          first.structuredContent,
        );
        const settled = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
        const binding = settled.subagents.find(
          (candidate) => candidate.id === task.id,
        )?.remoteChild;
        expect(binding?.stoppedThere).toBe(true);
        expect(binding?.stopCount).toBeUndefined();
        expect(yield* Ref.get(thread.interrupted)).toBe(1);
        const retried = yield* a.call("task_cancel", second, reissued);
        expect(retried.isError, JSON.stringify(retried.content)).toBe(false);
        yield* stoppedThere(a, task.id, 1);
        expect((yield* a.call("task_cancel", second, reissued)).structuredContent).toEqual(
          retried.structuredContent,
        );
        expect(yield* Ref.get(thread.interrupted)).toBe(2);
      }),
    ).pipe(Effect.provide(makeParentRegistry)),
);

it.effect.each(["current", "legacy"] as const)(
  "a %s bound cancel receipt survives credential reissue",
  (receipt) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const original = yield* issueParentScope();
        const task = yield* delegateToBox(a, original);
        const cancel = { taskId: task.taskId, clientRequestId: "bound:cancel_%25" };
        // Reproduce the old per-credential command ID through the real dispatcher.
        const { registryIssued: _registryIssued, ...legacyScope } = original;
        const first = yield* a.call(
          "task_cancel",
          cancel,
          receipt === "legacy" ? legacyScope : original,
        );
        expect(first.structuredContent).toEqual({
          taskId: task.taskId,
          status: "cancel_requested",
        });
        yield* stoppedThere(a, task.taskId, null);
        const reissued = yield* issueParentScope();
        expect(reissued.requestNamespace).not.toBe(original.requestNamespace);
        expect((yield* a.call("task_cancel", cancel, reissued)).structuredContent).toEqual(
          first.structuredContent,
        );
        const { subagents } = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"], {
          subagentIds: [task.taskId],
        });
        expect(subagents[0]?.remoteChild?.stoppedThere).toBe(true);
        expect(subagents[0]?.remoteChild?.stopCount).toBeUndefined();
        expect(yield* Ref.get(thread.interrupted)).toBe(1);
        yield* a.call("task_cancel", { ...cancel, clientRequestId: "bound:another" }, reissued);
        yield* stoppedThere(a, task.taskId, 1);
        expect(yield* Ref.get(thread.interrupted)).toBe(2);
      }),
    ).pipe(Effect.provide(makeParentRegistry)),
);

it.effect("replaying the original cancel after a newer debt keeps the newer generation owed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.holdFirstStop, true);
      const first = { taskId: delegated.taskId, clientRequestId: "cancel-original" };
      expect((yield* a.call("task_cancel", first)).structuredContent).toMatchObject({
        status: "cancel_requested",
      });
      yield* Deferred.await(thread.stopStarted);
      const later = { taskId: delegated.taskId, clientRequestId: "cancel-later" };
      expect((yield* a.call("task_cancel", later)).structuredContent).toMatchObject({
        status: "cancelled",
      });
      expect((yield* a.call("task_cancel", first)).structuredContent).toMatchObject({
        status: "cancel_requested",
      });
      const pending = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
      expect(
        pending.subagents.find((task) => task.id === delegated.taskId)?.remoteChild,
      ).toMatchObject({ stoppedThere: false, stopCount: 1 });
      yield* Deferred.succeed(thread.releaseStop, undefined);
      yield* stoppedThere(a, delegated.taskId, 1);
      expect(yield* Ref.get(thread.interrupted)).toBe(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task's result is its own run's whole last reply, not a later run's", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers, undefined, undefined, undefined, (wait) =>
        wait.pipe(
          Effect.map((result) =>
            result.timedOut
              ? result
              : {
                  ...result,
                  resultRun: { runId: boxLaterRunId, status: "completed" as const },
                },
          ),
        ),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Review the diff.",
        role: "review",
        target: { environmentId: box.environmentId },
        clientRequestId: "review-on-box",
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      const { taskId } = result.structuredContent as { taskId: NodeId };
      // The role reaches the thread there, as it does a child here.
      expect(yield* Ref.get(thread.message)).toBe(
        "Act as the review sub-agent for this task.\n\nReview the diff.",
      );

      // A reply longer than one read, then a later run's reply on the same thread.
      const long = "x".repeat(45_000);
      yield* Ref.set(thread.reply, long);
      yield* Ref.set(thread.laterReply, "Someone else asked a follow-up.");
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, taskId);
      expect(task?.status).toBe("completed");
      expect(task?.result).toBe(
        `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${long}`,
      );
      const status = yield* a.call("task_status", { taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: "gpt-5.4-mini",
      });
      // Every wait was for the run the launch started.
      const waits = yield* Ref.get(thread.waitedFor);
      expect(waits.length).toBeGreaterThan(0);
      expect(waits.every((runId) => runId === boxRunId)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task whose thread there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      // The task's run there ends after delegating a review of its own.
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.reply, "Started a review; I will answer when it reports.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, delegated.taskId).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The review reports and wakes the thread there, whose next run answers.
      yield* Ref.set(thread.laterReply, "The review found two issues; both are fixed.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "The review found two issues; both are fixed.",
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: null,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the same key from a re-issued provider session of the thread replays its task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const first = yield* delegateToBox(a);
      // A provider restart re-issues the thread's credential, and with it the request namespace.
      const reissued = {
        ...parentScope,
        requestNamespace: "provider-session:laptop-parent-2",
        thread: { ...parentScope.thread, providerSessionId: "provider-session:laptop-parent-2" },
      };
      const request = {
        task: "Run the full suite on the box.",
        target: {
          environmentId: box.environmentId,
          providerInstanceId: instanceId,
          model: "gpt-5.4",
        },
        mode: "async",
        clientRequestId: "suite-on-box",
      };
      const later = yield* a.call("delegate_task", request, reissued);
      expect(later.isError, JSON.stringify(later.content)).toBe(false);
      const second = later.structuredContent as {
        taskId: NodeId;
        remoteChild: { threadId: ThreadId };
      };
      expect(second.taskId).toBe(first.taskId);
      expect(second.remoteChild.threadId).toBe(first.remoteChild.threadId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);
      const changed = yield* a.call(
        "delegate_task",
        { ...request, task: "Delete the suite on the box." },
        reissued,
      );
      expect(changed.isError).toBe(true);
      expect(JSON.stringify(changed.content)).toContain("invalid_request");
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

// B3: the thread's key finds its intent before any link, peer or parent-run check.
it.effect(
  "B3: a re-issued same-key delegate replays its task with the link gone and no active run",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        const original = yield* issueParentScope();
        const first = yield* delegateToBox(a, original);
        const firstIntent = yield* a.intents.byTask(first.taskId);
        const launches = (yield* Ref.get(thread.launchCalls)).length;
        // The link is removed, so nothing can reach the box, and the parent's run ends.
        yield* a.links.unlink(box.environmentId);
        const now = yield* DateTime.now;
        const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const run = projection.runs.find((candidate) => candidate.id === parentRunId)!;
        yield* a.sink.write({
          commandId: CommandId.make("command:seed:laptop-parent-ended-b3"),
          events: [
            {
              id: EventId.make("event:seed-run-ended-b3:laptop-parent"),
              type: "run.updated",
              threadId: parentThreadId,
              runId: parentRunId,
              nodeId: parentRootNode,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
        });
        const reissued = yield* issueParentScope();
        expect(reissued.requestNamespace).not.toBe(original.requestNamespace);
        // The MCP tool refuses a caller with no active run before delegation, so the runtime
        // is called directly: an agent's own background work can still hold its credential.
        const later = yield* a.remote.delegate(reissued, {
          task: "Run the full suite on the box.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          mode: "async",
          clientRequestId: "suite-on-box",
        });
        expect(later.taskId).toBe(first.taskId);
        expect(firstIntent?.commandId).toBe(
          `command:mcp:${encodeURIComponent(`thread:${parentThreadId}`)}:remote-delegate:suite-on-box`,
        );
        expect(yield* Ref.get(thread.launchCalls)).toHaveLength(launches);
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );
      }),
    ).pipe(Effect.provide(makeParentRegistry)),
);

it.effect("replays a direct linked send after its delegated child completes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const child = yield* delegateToBox(a);
      const attachedScope = { ...parentScope, registryIssued: true } as const;
      const request = {
        environmentId: box.environmentId,
        threadId: child.remoteChild.threadId,
        message: "Include the smoke test.",
        clientRequestId: "send-before-child-completes",
      };
      const first = yield* a.call("t3_thread_send", request, attachedScope);
      expect(first.isError, JSON.stringify(first.content)).toBe(false);
      expect(yield* Ref.get(thread.sent)).toHaveLength(1);
      yield* Ref.set(thread.reply, "Original task complete.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, child.taskId)).toMatchObject({ status: "completed" });

      const retry = yield* a.call("t3_thread_send", request, attachedScope);
      expect(retry.isError, JSON.stringify(retry.content)).toBe(false);
      expect({
        deliveries: (yield* Ref.get(thread.sent)).length,
        tasks: (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.length,
      }).toEqual({ deliveries: 1, tasks: 1 });
      expect(retry.structuredContent).toEqual(first.structuredContent);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

// B3: the thread's key finds its intent before any link, peer or parent-run check.
it.effect(
  "B3: a re-issued same-key delegate replays its task with the link gone and no active run",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        const original = yield* issueParentScope();
        const first = yield* delegateToBox(a, original);
        const firstIntent = yield* a.intents.byTask(first.taskId);
        const launches = (yield* Ref.get(thread.launchCalls)).length;
        // The link is removed, so nothing can reach the box, and the parent's run ends.
        yield* a.links.unlink(box.environmentId);
        const now = yield* DateTime.now;
        const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const run = projection.runs.find((candidate) => candidate.id === parentRunId)!;
        yield* a.sink.write({
          commandId: CommandId.make("command:seed:laptop-parent-ended-b3"),
          events: [
            {
              id: EventId.make("event:seed-run-ended-b3:laptop-parent"),
              type: "run.updated",
              threadId: parentThreadId,
              runId: parentRunId,
              nodeId: parentRootNode,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
        });
        const reissued = yield* issueParentScope();
        expect(reissued.requestNamespace).not.toBe(original.requestNamespace);
        // The MCP tool refuses a caller with no active run before delegation, so the runtime
        // is called directly: an agent's own background work can still hold its credential.
        const later = yield* a.remote.delegate(reissued, {
          task: "Run the full suite on the box.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          mode: "async",
          clientRequestId: "suite-on-box",
        });
        expect(later.taskId).toBe(first.taskId);
        expect(firstIntent?.commandId).toBe(
          `command:mcp:${encodeURIComponent(`thread:${parentThreadId}`)}:remote-delegate:suite-on-box`,
        );
        expect(yield* Ref.get(thread.launchCalls)).toHaveLength(launches);
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );
      }),
    ).pipe(Effect.provide(makeParentRegistry)),
);

it.effect("replays a direct linked send after its delegated child completes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const child = yield* delegateToBox(a);
      const attachedScope = { ...parentScope, registryIssued: true } as const;
      const request = {
        environmentId: box.environmentId,
        threadId: child.remoteChild.threadId,
        message: "Include the smoke test.",
        clientRequestId: "send-before-child-completes",
      };
      const first = yield* a.call("t3_thread_send", request, attachedScope);
      expect(first.isError, JSON.stringify(first.content)).toBe(false);
      expect(yield* Ref.get(thread.sent)).toHaveLength(1);
      yield* Ref.set(thread.reply, "Original task complete.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, child.taskId)).toMatchObject({ status: "completed" });

      const retry = yield* a.call("t3_thread_send", request, attachedScope);
      expect(retry.isError, JSON.stringify(retry.content)).toBe(false);
      expect({
        deliveries: (yield* Ref.get(thread.sent)).length,
        tasks: (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.length,
      }).toEqual({ deliveries: 1, tasks: 1 });
      expect(retry.structuredContent).toEqual(first.structuredContent);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["Working before the provider failed."])(
  "reports the failed remote run's error instead of its earlier reply (%s)",
  (reply) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, reply);
        const error = "Provider failed: authentication expired on the destination.";
        yield* Ref.set(thread.error, error);
        yield* Ref.set(thread.status, "failed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "failed",
          result: error,
        });
        const status = yield* a.call("task_status", { taskId: delegated.taskId });
        expect(status.structuredContent).toMatchObject({
          status: "failed",
          summary: error,
          latestTerminalStatus: "failed",
          latestTerminalSummary: null,
        });
        const offered = yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );
        expect(Option.isSome(offered)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["tail-error", "middle-error", "reply-fallback", "cancel-refill"] as const)(
  "reads a failed task through full activity pages (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);
          const result = `Provider details: ${"detail ".repeat(8_000)}end.`;
          const middle = scenario !== "tail-error";
          const ownType = scenario === "reply-fallback" ? "assistant_message" : "error";
          const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
            Array.from({ length: count }, (_, index) => ({
              id: TurnItemId.make(`${prefix}:${index}`),
              runId,
              text: "discarded history ".repeat(120),
              type: "assistant_message",
            }));
          const timeline: Array<TimelineEntry> = [
            ...history(middle ? 150 : 300, boxRunId, "before"),
            { id: TurnItemId.make("selected"), runId: boxRunId, text: result, type: ownType },
            ...(middle ? history(200, boxLaterRunId, "later") : []),
            {
              id: TurnItemId.make("other-error"),
              runId: boxLaterRunId,
              text: "Wrong run",
              type: "error",
            },
          ];
          yield* Ref.set(thread.timeline, timeline);
          yield* Ref.set(thread.pageSize, 100);
          yield* Ref.set(thread.status, "failed");
          if (scenario === "cancel-refill") yield* Ref.set(thread.holdRefill, true);
          yield* Deferred.succeed(thread.finished, undefined);
          if (scenario === "cancel-refill") {
            yield* Deferred.await(thread.readStarted);
            yield* a.threads.stopDelegatedTasks({
              threadId: parentThreadId,
              commandId: CommandId.make("command:stop:mid-refill"),
            });
            yield* Deferred.succeed(thread.releaseRead, undefined);
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
            yield* Deferred.await(thread.interruptedOnce);
            expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
          } else {
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
              status: "failed",
              result,
            });
          }
          const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
          // A page moves on by however many items the response budget left it.
          const remaining = (read: OrchestratorMcpThreadReadInput) =>
            timeline.length - (read.afterPosition ?? 0);
          expect(pages[0]).toMatchObject({
            view: "activity",
            limit: 100,
            maxCharsPerItem: 20_000,
          });
          expect(pages.slice(1).some((read) => remaining(read) > 100)).toBe(true);
          for (const read of pages.slice(1))
            expect(read.maxCharsPerItem).toBe(remaining(read) > 100 ? 1 : 20_000);
          const forwards = pages.slice(1).map((read) => read.afterPosition ?? -1);
          expect(forwards).toEqual([...forwards].sort((left, right) => left - right));
          expect(new Set(forwards).size).toBe(forwards.length);
          const refills = reads.filter((read) => read.itemId !== undefined);
          expect(refills[0]).toMatchObject({ itemId: "selected", textOffset: middle ? 1 : 20_000 });
          if (scenario !== "cancel-refill") expect(refills).toHaveLength(middle ? 3 : 2);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }),
);

it.effect.each([
  "terminal",
  "long",
  "later-run",
  "sparse",
  "growing",
  "shrinking",
  "cancel",
  "run-outside-read-window",
  "cancelled",
  "interrupted",
] as const)("reads a successful task with an aligned tail probe (%s)", (scenario) =>
  Effect.gen(function* () {
    const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const result =
          scenario === "long"
            ? `Complete ${"detail ".repeat(12_000)}end.`
            : "Authoritative result.";
        const middle = scenario === "later-run" || scenario === "shrinking";
        const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
          Array.from({ length: count }, (_, index) => ({
            id: TurnItemId.make(`${prefix}:${index}`),
            runId,
            text: "History",
            type: scenario === "sparse" && index % 2 === 0 ? "error" : "assistant_message",
          }));
        const timeline: Array<TimelineEntry> = [
          ...history(middle ? 150 : 300, boxRunId, "before"),
          {
            id: TurnItemId.make("selected"),
            runId: boxRunId,
            text: result,
            type: "assistant_message",
          },
          ...(middle ? history(200, boxLaterRunId, "later") : []),
        ];
        yield* Ref.set(thread.timeline, timeline);
        yield* Ref.set(thread.pageSize, 100);
        if (scenario === "growing") {
          yield* Ref.set(
            thread.beforeTail,
            Ref.set(thread.timeline, [...timeline, ...history(101, boxLaterRunId, "growth")]),
          );
        }
        if (scenario === "shrinking") {
          yield* Ref.set(thread.beforeTail, Ref.set(thread.timeline, timeline.slice(0, 151)));
        }
        if (scenario === "cancel") {
          yield* Ref.set(
            thread.beforeTail,
            Effect.gen(function* () {
              yield* Deferred.succeed(thread.readStarted, undefined);
              yield* Deferred.await(thread.releaseRead);
            }),
          );
        }
        if (scenario === "run-outside-read-window") yield* Ref.set(thread.omitRunFromReads, true);
        const delegated = yield* delegateToBox(a);
        const status =
          scenario === "cancelled" || scenario === "interrupted" ? scenario : "completed";
        const modelNote = scenario === "terminal" || scenario === "long";
        if (modelNote) yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
        yield* Ref.set(thread.status, status);
        yield* Deferred.succeed(thread.finished, undefined);
        if (scenario === "cancel") {
          yield* Deferred.await(thread.readStarted);
          yield* a.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:tail-probe"),
          });
          yield* Deferred.succeed(thread.releaseRead, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
          yield* Deferred.await(thread.interruptedOnce);
          expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
        } else {
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status,
            result: modelNote
              ? `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${result}`
              : result,
          });
        }
        const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
        // The thread's final page starts at its canonical 100-item boundary.
        const tailPosition = Math.floor(timeline.length / 100) * 100 - 1;
        // Starts after the prompt, a cursor every peer accepts.
        expect(pages.at(0)?.afterPosition).toBe(0);
        expect(
          pages.every(
            (read) =>
              read.view === "messages" && read.limit === 100 && read.maxCharsPerItem === 20_000,
          ),
        ).toBe(true);
        if (scenario === "cancelled" || scenario === "interrupted") {
          // A run that did not complete keeps the established scan, without the probe.
          expect(pages.map((read) => read.afterPosition)).not.toContain(tailPosition);
          const forwards = pages.slice(1).map((read) => read.afterPosition ?? -1);
          expect(forwards.length).toBeGreaterThan(0);
          expect(forwards).toEqual([...forwards].sort((left, right) => left - right));
        } else {
          expect(pages.at(1)?.afterPosition).toBe(tailPosition);
          const rest = pages.slice(2);
          if (scenario === "later-run" || scenario === "shrinking" || scenario === "growing") {
            // An inconclusive tail falls back to scanning from where the first page ended.
            expect(rest.length).toBeGreaterThan(0);
            const resumed = rest.map((read) => read.afterPosition ?? -1);
            expect(resumed[0]).toBeLessThan(tailPosition);
            expect(resumed).toEqual([...resumed].sort((left, right) => left - right));
          } else {
            // A terminal page holding the run's last reply ends the read there.
            expect(rest).toHaveLength(0);
          }
        }
        const refills = reads.filter((read) => read.itemId !== undefined);
        expect(refills).toHaveLength(scenario === "long" ? 4 : 0);
        if (scenario === "long")
          expect(refills.map((read) => read.textOffset)).toEqual([20_000, 40_000, 60_000, 80_000]);
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }),
);

it.effect("fails the task when its thread there is gone, or the link here is", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      yield* Ref.set(thread.gone, true);
      const gone = yield* delegateToBox(a);
      const failed = yield* taskResult(a, gone.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toContain("was not found");

      // The link is forgotten here while the task runs there.
      yield* Ref.set(thread.gone, false);
      const forgotten = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: { environmentId: box.environmentId },
          clientRequestId: "forgotten",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      yield* a.links.unlink(box.environmentId);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const unlinked = yield* taskResult(a, forgotten.taskId);
      expect(unlinked?.status).toBe("failed");
      expect(unlinked?.result).toContain("not linked to");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancel ends the task here even when the link is gone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      // Let the follower enter its original pending wait before unlink/cancel race.
      yield* Deferred.await(thread.waitStarted);
      yield* a.links.unlink(box.environmentId);
      const cancel = yield* a.call("task_cancel", { taskId: delegated.taskId });
      expect(cancel.structuredContent).toEqual({
        taskId: delegated.taskId,
        status: "cancel_requested",
      });
      const task = yield* taskResult(a, delegated.taskId);
      expect(task?.status).toBe("cancelled");
      expect(task?.result).toContain("Stop requested in Box");
      expect(yield* Ref.get(thread.interrupted)).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([false, true])(
  "a parent stopped during final-text read keeps its result and retries a stop defect (%s)",
  (defect) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        let stopAttempts = 0;
        const a = yield* makeLaptop(
          database,
          offers,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          {
            afterScopedStop: Effect.suspend(() => {
              stopAttempts++;
              return defect && stopAttempts === 1
                ? Effect.die("synthetic defect after remote stop")
                : Effect.void;
            }),
          },
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);

        // The task's run ends there, and while the follower reads its reply,
        // the parent here is stopped: more work may follow that run there.
        yield* Ref.set(thread.holdRead, true);
        yield* Ref.set(thread.reply, "Done there.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* Deferred.await(thread.readStarted);
        yield* a.threads.stopDelegatedTasks({
          threadId: parentThreadId,
          commandId: CommandId.make("command:stop:laptop-parent-mid-read"),
        });
        yield* Deferred.succeed(thread.releaseRead, undefined);

        // The Stop's result stands, and the thread there is still stopped.
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
        expect(yield* stoppedThere(a, delegated.taskId, null)).toMatchObject({
          status: "interrupted",
        });
        expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
        expect(stopAttempts).toBe(defect ? 2 : 1);
      }),
    ).pipe(
      Effect.timeout(Duration.seconds(8)),
      Effect.provide(NodeHttpServer.layerTest),
      TestClock.withLive,
    ),
);

it.effect("a Stop refused by lowered parent modes retains the original remote debt", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const stopRefused = yield* Deferred.make<OrchestratorMcpFailure>();
      const a = yield* makeLaptop(database, offers, undefined, (error) =>
        Deferred.succeed(stopRefused, error).pipe(Effect.asVoid),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      // The parent is lowered below the full-access thread there, then stopped.
      yield* a.orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("command:lower:laptop-parent"),
        threadId: parentThreadId,
        runtimeMode: "approval-required",
      });
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-lowered"),
      });

      const refusal = yield* Deferred.await(stopRefused);
      expect(refusal.code).toBe("runtime_mode_escalation_denied");
      expect(refusal.message).toMatch(/\bfull-access\b.*approval-required/);
      const pending = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id === delegated.taskId,
      );
      expect(pending).toMatchObject({
        id: delegated.taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        status: "interrupted",
        result: "Stopped with its parent.",
        remoteChild: { ...delegated.remoteChild, runId: boxRunId },
      });
      expect(pending?.remoteChild?.stoppedThere).not.toBe(true);
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([
        { parentThreadId, taskId: delegated.taskId },
      ]);
      expect(yield* Ref.get(thread.stops)).toEqual([]);
      expect(yield* Ref.get(thread.interrupted)).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stopping the parent stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      // What the delegated-tasks.stop effect runs once the parent's Stop commits.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent"),
        reason: "User stopped",
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "interrupted",
        result: "Stopped with its parent: User stopped",
      });
      // The follower sees it ended here and stops it there.
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the parent's Stop queues stopping a task that runs only there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      yield* delegateToBox(a);
      yield* a.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:thread-stop:remote-only"),
        threadId: parentThreadId,
        reason: "User stopped",
      });
      const sql = Context.get(database, SqlClient.SqlClient);
      const outbox = yield* sql<{ readonly effect_type: string }>`
        SELECT effect_type
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${parentThreadId}
      `;
      expect(outbox.some((row) => row.effect_type === "delegated-tasks.stop")).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A follower retry schedule the test steps: each failed attempt is offered, then waits for `retry`. */
const steppedRetries = Effect.gen(function* () {
  const failed = yield* Queue.unbounded<void>();
  const retry = yield* Queue.unbounded<void>();
  const schedule = Schedule.forever.pipe(
    Schedule.tap(() => Queue.offer(failed, undefined).pipe(Effect.andThen(Queue.take(retry)))),
  );
  return { failed, retry, schedule };
});

it.effect("ambiguous link failures keep following the original run without issuing Stop", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const failures = [
        new OrchestratorMcpFailure({ code: "capability_denied", message: "HTTP 401" }),
        new OrchestratorMcpFailure({ code: "orchestration_error", message: "HTTP 404" }),
      ];
      const a = yield* makeLaptop(database, offers, undefined, undefined, undefined, (wait) => {
        const failure = failures.shift();
        return failure === undefined ? wait : Effect.fail(failure);
      }).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule));
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      for (let i = 0; i < 2; i++) {
        yield* Queue.take(retries.failed);
        const task = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents[0];
        expect(task?.result).toBeNull();
        expect(task?.remoteChild?.stoppedThere).toBeUndefined();
        yield* Queue.offer(retries.retry, undefined);
      }
      yield* Ref.set(thread.reply, "Recovered.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "Recovered.",
      });
      expect(yield* Ref.get(thread.stops)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
);

it.effect("backs off when a wait returns immediately without progress", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const repeated = yield* Deferred.make<void>();
      let waits = 0;
      const a = yield* makeLaptop(database, offers, undefined, undefined, undefined, (wait) =>
        ++waits === 1 ? wait : Deferred.succeed(repeated, undefined).pipe(Effect.andThen(wait)),
      ).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule));
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* Deferred.succeed(thread.finished, undefined);
      const delegated = yield* delegateToBox(a);
      expect(
        yield* Effect.raceFirst(
          Queue.take(retries.failed).pipe(Effect.as("backoff")),
          Deferred.await(repeated).pipe(Effect.as("immediate")),
        ),
      ).toBe("backoff");
      yield* Ref.set(thread.reply, "Recovered.");
      yield* Ref.set(thread.status, "completed");
      yield* Queue.offer(retries.retry, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "Recovered.",
      });
      expect(waits).toBe(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const parkingProbe = Effect.gen(function* () {
  const retries = yield* steppedRetries;
  const follower = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
  return {
    schedule: retries.schedule,
    beforeFollow: Effect.withFiber((fiber) => Deferred.succeed(follower, fiber)).pipe(
      Effect.asVoid,
    ),
    outcome: Deferred.await(follower).pipe(
      Effect.flatMap(Fiber.await),
      Effect.map((exit) => (exit._tag === "Success" ? "parked" : "failed")),
      Effect.raceFirst(Queue.take(retries.failed).pipe(Effect.as("retry"))),
    ),
  };
});

it.effect.each(["run", "binding"] as const)(
  "startup parks an old task without its original %s and leaves it open",
  (missing) =>
    Effect.scoped(
      Effect.gen(function* () {
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const probe = yield* parkingProbe;
        let waits = 0;
        const a = yield* makeLaptop(
          database,
          offers,
          undefined,
          undefined,
          undefined,
          (wait) => {
            waits++;
            return wait;
          },
          undefined,
          undefined,
          { beforeFollow: probe.beforeFollow },
        ).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, probe.schedule));
        yield* seedParent(a);
        yield* a.orchestrator.dispatch({
          type: "delegated_task.remote.request",
          commandId: CommandId.make("command:old-remote-task"),
          parentThreadId,
          parentRunId,
          parentNodeId: parentRootNode,
          task: "Old remote task",
          driver: ProviderDriverKind.make("remote"),
          modelSelection,
          remoteChild: {
            environmentId: box.environmentId,
            threadId: ThreadId.make("thread:old-remote-task"),
            label: "Box",
            ...(missing === "run" ? {} : { runId: boxRunId }),
          },
          completionWake: "always",
        });
        yield* a.remote.start();
        expect(yield* probe.outcome).toBe("parked");
        expect(waits).toBe(0);
        const task = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents[0];
        expect(task?.result).toBeNull();
        expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([
          { parentThreadId, taskId: task?.id },
        ]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["missing link", "replacement link", "missing target"] as const)(
  "parks Stop debt for a %s and recovers it on restart with the original binding",
  (absence) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const original = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
        const delegated = yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeLaptop(
              database,
              offers,
              original,
              undefined,
              undefined,
              () => Effect.never,
            );
            yield* linkTo(before.links, b, "full-access");
            yield* seedParent(before);
            const task = yield* delegateToBox(before);
            yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
            yield* before.call("task_cancel", { taskId: task.taskId });
            expect(yield* taskResult(before, task.taskId)).toMatchObject({ status: "cancelled" });
            return task;
          }),
        );
        yield* Ref.set(b.descriptor, box);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const probe = yield* parkingProbe;
            const calls: string[] = [];
            const missingTarget = absence === "missing target";
            yield* Ref.set(thread.gone, missingTarget);
            const parked = yield* makeLaptop(
              database,
              offers,
              missingTarget ? original : undefined,
              undefined,
              undefined,
              undefined,
              (name) => calls.push(name),
              undefined,
              { beforeFollow: probe.beforeFollow },
            ).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, probe.schedule));
            if (absence === "replacement link") yield* linkTo(parked.links, b, "full-access");
            yield* parked.remote.start();
            expect(yield* probe.outcome).toBe("parked");
            expect(calls).toEqual(
              missingTarget ? ["orchestrator_capabilities", "t3_delegated_task_stop"] : [],
            );
            expect(yield* parked.projections.getOpenRemoteDelegatedTasks).toEqual([
              { parentThreadId, taskId: delegated.taskId },
            ]);
          }),
        );
        expect(yield* Ref.get(thread.stops)).toEqual([]);
        yield* Ref.set(thread.gone, false);
        const after = yield* makeLaptop(database, offers, original);
        yield* after.remote.start();
        expect(yield* stoppedThere(after, delegated.taskId, null)).toMatchObject({
          status: "cancelled",
        });
        expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([]);
        expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follower that keeps hitting defects fails the task and wakes the parent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const attempts = yield* Ref.make(0);
      // The defect carries internal detail that the task's result must not.
      const beforeFollow = Ref.update(attempts, (count) => count + 1).pipe(
        Effect.andThen(Effect.die(new Error("A follow attempt hit a bug: defect-detail-4f1c9e"))),
      );
      const a = yield* makeLaptop(
        database,
        offers,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { beforeFollow },
      ).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule));
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* Queue.take(retries.failed).pipe(
        Effect.andThen(Queue.offer(retries.retry, undefined)),
        Effect.forever,
        Effect.forkScoped,
      );

      const delegated = yield* delegateToBox(a);
      const task = yield* taskResult(a, delegated.taskId);
      expect(yield* Ref.get(attempts)).toBe(3);
      expect(task?.status).toBe("failed");
      expect(task?.result).toContain(delegated.remoteChild.threadId);
      expect(task?.result).not.toContain("defect-detail-4f1c9e");
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["a still-running wait", "a failed attempt"] as const)(
  "defects separated by %s do not add up to giving up",
  (between) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        const attempts = yield* Ref.make(0);
        const defect = Effect.die(new Error("A follow attempt hit a bug."));
        const script = [
          defect,
          between === "a still-running wait"
            ? Effect.void
            : Effect.fail(
                new Orchestrator.OrchestratorProjectionError({ threadId: parentThreadId }),
              ),
          defect,
          between === "a still-running wait"
            ? Effect.void
            : Effect.fail(
                new Orchestrator.OrchestratorProjectionError({ threadId: parentThreadId }),
              ),
          defect,
        ];
        // Past the script, the run there has ended, so the next attempt completes the task.
        const beforeFollow = Ref.getAndUpdate(attempts, (count) => count + 1).pipe(
          Effect.flatMap(
            (count) =>
              script[count] ??
              Ref.set(thread.reply, "All green.").pipe(
                Effect.andThen(Ref.set(thread.status, "completed")),
              ),
          ),
        );
        // Each wait there answers at once that its run is still running.
        yield* Deferred.succeed(thread.finished, undefined);
        const a = yield* makeLaptop(
          database,
          offers,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { beforeFollow },
        ).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule));
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* Queue.take(retries.failed).pipe(
          Effect.andThen(Queue.offer(retries.retry, undefined)),
          Effect.forever,
          Effect.forkScoped,
        );

        const delegated = yield* delegateToBox(a);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "All green.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Waits until the task here records that the `stopCount`th Stop after its result reached there. */
const stoppedThere = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  taskId: NodeId,
  // `null` for a cancel's stop, which carries no count.
  stopCount: number | null = 1,
) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.remoteChild?.stoppedThere === true &&
          stored.event.payload.remoteChild.stopCount === (stopCount ?? undefined),
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

it.effect("a follower that keeps hitting defects leaves a stop it owes owed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      // Follow attempts hit a defect only once the task has its result.
      const broken = yield* Ref.make(false);
      const follower = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const beforeFollow = Ref.get(broken).pipe(
        Effect.flatMap((isBroken) =>
          isBroken
            ? Effect.withFiber((fiber) => Deferred.succeed(follower, fiber)).pipe(
                Effect.andThen(Effect.die(new Error("A follow attempt hit a bug."))),
              )
            : Effect.void,
        ),
      );
      const a = yield* makeLaptop(
        database,
        offers,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { beforeFollow },
      ).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule));
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);
      yield* Ref.set(broken, true);
      yield* Queue.take(retries.failed).pipe(
        Effect.andThen(Queue.offer(retries.retry, undefined)),
        Effect.forever,
        Effect.forkScoped,
      );

      // The Stop owes one stop there, which every attempt to send fails on.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-defective-follower"),
      });
      const owedAgain = a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === delegated.taskId &&
              (stored.event.payload.remoteChild?.stopCount ?? 0) > 1,
          ),
          Stream.runHead,
          Effect.flatMap((owed) =>
            Option.isSome(owed) ? Effect.succeed("owed another stop" as const) : Effect.never,
          ),
        );
      const ended = yield* Deferred.await(follower).pipe(
        Effect.flatMap(Fiber.await),
        Effect.as("follower ended" as const),
        Effect.raceFirst(owedAgain),
      );
      expect(ended).toBe("follower ended");
      const { subagents } = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(subagents[0]).toMatchObject({
        status: "completed",
        result: "All green.",
        remoteChild: { stoppedThere: false, stopCount: 1 },
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "the periodic scan binds and follows an accepted SEND after the bind transaction rolls back",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const sql = Context.get(database, SqlClient.SqlClient);
        const a = yield* makeLaptop(database, offers);
        yield* a.remote.start();
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "All green.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);

        yield* sql`CREATE TEMP TRIGGER fail_follow_up_bind BEFORE UPDATE OF status
        ON jones_remote_delegation_intents WHEN NEW.status = 'recorded'
        AND json_extract(NEW.envelope_json, '$.kind') = 'remote-followup/v1'
        BEGIN SELECT RAISE(ABORT, 'Synthetic follow-up bind failure'); END`;
        const sent = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Now run the slow suite too.",
          clientRequestId: "slow-suite-follow-up",
        });
        expect(sent.isError).toBe(true);
        const [pending] = yield* sql<{ task_id: NodeId; run_id: RunId; status: string }>`
        SELECT task_id, json_extract(launched_json, '$.runId') AS run_id, status
        FROM jones_remote_delegation_intents
        WHERE json_extract(envelope_json, '$.kind') = 'remote-followup/v1'`;
        expect(pending).toMatchObject({ status: "pending", run_id: boxLaterRunId });
        const { subagents } = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"], {
          subagentIds: [pending!.task_id],
        });
        expect(subagents[0]?.remoteChild).toBeUndefined();
        yield* sql`DROP TRIGGER fail_follow_up_bind`;

        yield* Ref.set(thread.laterReply, "The slow suite passes too.");
        yield* Deferred.succeed(thread.laterFinished, undefined);
        yield* TestClock.adjust(120_000);
        expect(yield* taskResult(a, pending!.task_id)).toMatchObject({
          status: "completed",
          result: "The slow suite passes too.",
          remoteChild: { runId: pending!.run_id },
        });
        expect(yield* Ref.get(thread.sent)).toHaveLength(1);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stopping the parent stops follow-up work on a task there that has its result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "All green.",
      });

      // The parent sends the thread there a follow-up, which starts a run there as a new task.
      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
        clientRequestId: "slow-suite-follow-up",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
      // The caller's retry with its same key is that follow-up again: nothing is sent there twice.
      const retried = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
        clientRequestId: "slow-suite-follow-up",
      });
      expect(retried.isError, JSON.stringify(retried.content)).toBe(false);
      expect(retried.structuredContent).toMatchObject({ taskId: followUpId });
      expect(yield* Ref.get(thread.sent)).toEqual([
        "**T3M** · From Laptop parent (remote environment `environment-laptop`, thread `thread:laptop-parent`; via linked client T3 Code · Laptop) · Sent: 12/31 19:00:00\n\nNow run the slow suite too.",
      ]);
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-after-result"),
      });
      // The thread there is stopped as Stop does, for each task, and the first keeps its result.
      const task = yield* stoppedThere(a, delegated.taskId);
      expect(yield* stoppedThere(a, followUpId, null)).toMatchObject({ status: "interrupted" });
      expect((yield* Ref.get(thread.stops)).toSorted()).toEqual([
        "delegated-tasks",
        "delegated-tasks",
        "thread.stop",
        "thread.stop",
      ]);
      expect(task).toMatchObject({ status: "completed", result: "All green." });
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);

      // A second Stop owes a second stop there, not a replay of the first.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-again"),
      });
      expect(yield* stoppedThere(a, delegated.taskId, 2)).toMatchObject({ status: "completed" });
      expect(yield* stoppedThere(a, followUpId, 1)).toMatchObject({ status: "interrupted" });
      expect(yield* Ref.get(thread.interrupted)).toBe(4);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { order: "sent", queuedFirst: false },
  // Concurrent sends may be recorded here in the opposite order they run there.
  { order: "recorded out of order", queuedFirst: true },
])(
  "a follow-up there ends with its own reply, not one queued behind it ($order)",
  ({ queuedFirst }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* a.remote.start();
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "All green.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);

        const sendFollowUp = a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Now run the slow suite too.",
          clientRequestId: "slow-suite-follow-up",
        });
        const sendQueued = a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Then the flaky suite.",
          clientRequestId: "flaky-suite-follow-up",
          mode: "queue",
        });
        const [first, second] = queuedFirst
          ? [sendQueued, sendFollowUp]
          : [sendFollowUp, sendQueued];
        const firstSent = yield* first;
        yield* TestClock.adjust("1 second");
        const secondSent = yield* second;
        const [followUp, queued] = queuedFirst ? [secondSent, firstSent] : [firstSent, secondSent];
        const followUpId = (followUp.structuredContent as { taskId: NodeId }).taskId;
        expect((queued.structuredContent as { taskId?: NodeId }).taskId).toBeDefined();

        // The thread there settles on the queued run, after the follow-up's own run ended.
        yield* Ref.set(thread.laterReply, "The slow suite passes too.");
        yield* Ref.set(thread.queuedReply, "The flaky suite passes.");
        yield* Deferred.succeed(thread.laterFinished, undefined);
        expect(yield* taskResult(a, followUpId)).toMatchObject({
          status: "completed",
          result: "The slow suite passes too.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a linked follow-up waits for its own nested completion wake", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "Initial task complete.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);
      const followUp = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Start a nested review and return the findings.",
        clientRequestId: "nested-review-follow-up",
      });
      const { taskId } = followUp.structuredContent as { taskId: NodeId };
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.laterReply, "The review is in progress.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, taskId).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");
      yield* Ref.set(thread.queuedReply, "The nested review found one issue.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, taskId)).toMatchObject({
        status: "completed",
        result: "The nested review found one issue.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  {
    restarted: "follow-up",
    of: boxLaterRunId,
    laterReply: "Running the slow suite…",
    restartReply: "The slow suite passes too.",
    queuedReply: "The flaky suite passes.",
  },
  {
    restarted: "queued",
    of: boxQueuedRunId,
    laterReply: "The slow suite passes too.",
    restartReply: "The flaky suite passes.",
    queuedReply: "Running the flaky suite…",
  },
])(
  "a follow-up there ends with its own reply when the $restarted run is restarted",
  ({ of, laterReply, restartReply, queuedReply }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* a.remote.start();
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "All green.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);

        const followUp = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Now run the slow suite too.",
          clientRequestId: "slow-suite-follow-up",
        });
        yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Then the flaky suite.",
          clientRequestId: "flaky-suite-follow-up",
          mode: "queue",
        });
        const followUpId = (followUp.structuredContent as { taskId: NodeId }).taskId;

        // The thread there settles on the queued run, after one of the two was restarted.
        yield* Ref.set(thread.laterReply, laterReply);
        yield* Ref.set(thread.queuedReply, queuedReply);
        yield* Ref.set(thread.restart, { of, reply: restartReply });
        yield* Deferred.succeed(thread.laterFinished, undefined);
        expect(yield* taskResult(a, followUpId)).toMatchObject({
          status: "completed",
          result: "The slow suite passes too.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up sent after the parent's own run ended is still a task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      // The parent's turn ends, while a background agent of its own still holds its credential.
      const now = yield* DateTime.now;
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const run = projection.runs.find((candidate) => candidate.id === parentRunId)!;
      yield* a.sink.write({
        commandId: CommandId.make("command:seed:laptop-parent-ended"),
        events: [
          {
            id: EventId.make("event:seed-background-agent:laptop-parent"),
            type: "provider-thread.updated",
            threadId: parentThreadId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...projection.providerThreads[0]!,
              pendingBackgroundTasks: [{ taskId: "native-agent", kind: "subagent" }],
              updatedAt: now,
            },
          },
          {
            id: EventId.make("event:seed-run-ended:laptop-parent"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: parentRootNode,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });

      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
        clientRequestId: "slow-suite-follow-up",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUp = sent.structuredContent as { taskId?: NodeId };
      expect(followUp.taskId, JSON.stringify(followUp)).toBeDefined();
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === followUp.taskId)).toMatchObject({
        runId: parentRunId,
        status: "running",
      });

      // Its run there ends with its own reply, and the parent wakes for it.
      const wakes = (
        seen: ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>,
      ) => seen.filter((offer) => offer.threadId === parentThreadId).length;
      const wokenBefore = wakes(yield* SubscriptionRef.get(offers));
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, followUp.taskId!)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => wakes(seen) > wokenBefore),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a delayed Stop acknowledgement leaves a newer Stop owed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      yield* Ref.set(thread.holdFirstStop, true);
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:delayed-first"),
      });
      yield* Deferred.await(thread.stopStarted);
      // Work starts after the first Stop landed there, but before its acknowledgement returns.
      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Run another check.",
        clientRequestId: "another-check-follow-up",
      });
      const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:delayed-second"),
      });
      const pending = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
      expect(
        pending.subagents.find((task) => task.id === delegated.taskId)?.remoteChild,
      ).toMatchObject({ stoppedThere: false, stopCount: 2 });
      yield* Deferred.succeed(thread.releaseStop, undefined);
      expect(yield* stoppedThere(a, delegated.taskId, 2)).toMatchObject({
        status: "completed",
        result: "All green.",
      });
      // The follow-up the work became is stopped there too, as its own task.
      expect(yield* stoppedThere(a, followUpId, null)).toMatchObject({ status: "interrupted" });
      expect(yield* Ref.get(thread.interrupted)).toBe(3);
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a Stop on a task that has its result reaches there after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      // The laptop records the Stop, then goes away before its follower sends it.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const task = yield* delegateToBox(before);
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
          yield* taskResult(before, task.taskId);
          yield* before.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:laptop-parent-before-restart"),
          });
          return task;
        }),
      );
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      const after = yield* makeLaptop(database, offers, linking);
      expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([
        { parentThreadId, taskId: delegated.taskId },
      ]);
      yield* after.remote.start();
      expect(yield* stoppedThere(after, delegated.taskId)).toMatchObject({ status: "completed" });
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a parent stopped while the box is unreachable still stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(database, offers).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // The box sleeps as soon as the task is there, so its follower's first attempt fails.
      yield* Ref.set(
        thread.afterLaunch,
        Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere")),
      );
      const delegated = yield* delegateToBox(a);
      yield* Queue.take(retries.failed);
      // The parent is stopped meanwhile.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-offline"),
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });

      // Once the box is back, the follower's next attempt stops the task there.
      yield* Ref.set(b.descriptor, box);
      yield* Queue.offer(retries.retry, undefined);
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task cancelled while the box is unreachable is stopped there after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // Its links outlive the restart, so the box knows it as the same link session.
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      // The laptop cancels while the box sleeps, then restarts before it wakes.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const task = yield* delegateToBox(before);
          yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
          yield* before.call("task_cancel", { taskId: task.taskId });
          expect(yield* taskResult(before, task.taskId)).toMatchObject({ status: "cancelled" });
          return task;
        }),
      );
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* Ref.set(b.descriptor, box);
      const after = yield* makeLaptop(database, offers, linking);
      yield* after.remote.start();
      yield* Deferred.await(thread.interruptedOnce);
      // Once the stop is recorded, nothing is owed there any more.
      yield* stoppedThere(after, delegated.taskId, null);
      expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([]);
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      // The result here is still the cancel's.
      expect(yield* taskResult(after, delegated.taskId)).toMatchObject({ status: "cancelled" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancel during a runless launch park reaches the original remote run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const parking = yield* Deferred.make<void>();
      const finishPark = yield* Deferred.make<void>();
      const a = yield* makeLaptop(
        database,
        offers,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          onReconciliationHold: Deferred.succeed(parking, undefined).pipe(
            Effect.andThen(Deferred.await(finishPark)),
          ),
        },
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* Ref.set(thread.runless, true);
      const launch = yield* delegateToBox(a).pipe(Effect.forkChild);
      yield* Deferred.await(parking);
      const { subagents } = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
      const [task] = subagents;
      expect(task?.remoteChild).toBeUndefined();
      yield* Ref.set(thread.runless, false);
      const cancel = yield* a.call("task_cancel", { taskId: task!.id });
      expect(cancel.isError, JSON.stringify(cancel.content)).toBe(false);
      yield* Deferred.succeed(finishPark, undefined);
      yield* Fiber.join(launch);
      yield* stoppedThere(a, task!.id, null);
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      expect(yield* Ref.get(thread.launchCalls)).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["original", "latest", "ambiguous", "replacement"] as const)(
  "a runless remote launch reconciles only with original run evidence (%s)",
  (evidence) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        let initialHold = true;
        const parkedAgain = yield* Deferred.make<void>();
        const a = yield* makeLaptop(
          database,
          offers,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          {
            onReconciliationHold: Effect.suspend(() => {
              if (initialHold) {
                initialHold = false;
                return Effect.void;
              }
              return Deferred.succeed(parkedAgain, undefined);
            }),
          },
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        // As a task recorded before its run was kept, whose thread there is idle.
        yield* Ref.set(thread.runless, true);
        yield* Ref.set(thread.reply, "Done before it was followed.");

        const delegated = yield* delegateToBox(a);
        const originalTask = (yield* a.orchestrator.getThreadProjection(
          parentThreadId,
        )).subagents.find((task) => task.id === delegated.taskId);
        expect(originalTask).toMatchObject({
          id: delegated.taskId,
          threadId: parentThreadId,
          status: "waiting",
          result: null,
        });
        expect(originalTask?.remoteChild).toBeUndefined();
        expect(originalTask?.completionDelivery).toBeUndefined();
        const originalIntent = yield* a.intents.byTask(delegated.taskId);
        if (originalIntent === undefined || originalIntent.launched === null)
          return yield* Effect.die("The original runless launch response was not retained");
        expect(originalIntent).toMatchObject({
          commandId: "command:mcp:provider-session%3Alaptop-parent:remote-delegate:suite-on-box",
          taskId: delegated.taskId,
          status: "pending",
          launchStarted: true,
          envelope: {
            environmentId: box.environmentId,
            request: { parentThreadId },
            launch: { clientRequestId: "delegate:thread:laptop-parent:suite-on-box" },
          },
          launched: { threadId: yield* Ref.get(thread.launched), runId: null },
        });
        const lookup = yield* a.call("t3_delegate_task_lookup", {
          clientRequestId: "suite-on-box",
          environmentId: box.environmentId,
        });
        expect(lookup.structuredContent).toEqual({
          outcome: "confirmed",
          localTask: { taskId: delegated.taskId, terminalStatus: null },
          receiverThreadId: originalIntent.launched.threadId,
          receiverRunId: null,
          stopDuty: "none",
        });
        expect(
          (yield* a.call("task_status", { taskId: delegated.taskId })).structuredContent,
        ).toMatchObject({
          hasPendingQuestion: false,
          waitReason: { kind: "reconciliation", environmentId: box.environmentId },
        });
        const originalCalls = yield* Ref.get(thread.launchCalls);
        expect(originalCalls).toHaveLength(1);
        if (evidence === "latest") {
          yield* Ref.set(thread.launchLookupEvidence, "shell");
          const now = yield* DateTime.now;
          yield* Ref.set(thread.laterRun, {
            id: boxLaterRunId,
            threadId: originalIntent.launched.threadId,
            ordinal: 2,
            status: "completed",
            modelSelection,
            requestedAt: now,
            startedAt: now,
            completedAt: now,
          } as OrchestrationV2Run);
          yield* Ref.set(thread.laterReply, "Unrelated latest reply.");
        } else {
          yield* Ref.set(thread.runless, false);
          if (evidence === "ambiguous") yield* Ref.set(thread.launchLookupEvidence, "ambiguous");
          if (evidence === "replacement") {
            yield* a.links.unlink(box.environmentId);
            yield* linkTo(a.links, b, "full-access");
          }
        }
        if (evidence === "original") {
          const proof = yield* a.call("t3_delegate_task_lookup", {
            clientRequestId: "suite-on-box",
            environmentId: box.environmentId,
          });
          expect(proof.structuredContent).toMatchObject({ receiverRunId: boxRunId });
          expect(yield* a.intents.byTask(delegated.taskId)).toEqual(originalIntent);
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
        }
        const replayed = yield* delegateToBox(a);
        expect(replayed.taskId).toBe(delegated.taskId);
        if (evidence === "original") {
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status: "completed",
            result: "Done before it was followed.",
            remoteChild: { runId: boxRunId },
          });
          expect(yield* a.intents.byTask(delegated.taskId)).toMatchObject({
            status: "recorded",
            launched: { runId: boxRunId },
          });
          const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
          expect(tasks).toHaveLength(1);
          const sql = Context.get(database, SqlClient.SqlClient);
          expect(
            yield* sql`SELECT command_type, COUNT(*) AS count
            FROM orchestration_command_receipts WHERE aggregate_id = ${parentThreadId}
            AND command_type IN ('delegated_task.remote.bind', 'delegated_task.remote.complete')
            GROUP BY command_type ORDER BY command_type`,
          ).toEqual([
            { command_type: "delegated_task.remote.bind", count: 1 },
            { command_type: "delegated_task.remote.complete", count: 1 },
          ]);
          expect(yield* Ref.get(thread.waitedFor)).toEqual([boxRunId]);
          expect(yield* Ref.get(thread.launchCalls)).toEqual(originalCalls);
          return;
        }
        yield* Deferred.await(parkedAgain);
        const noticeCommand = CommandId.make(`${originalIntent.commandId}:reconciliation-notice`);
        const notice = yield* a.orchestrator
          .streamStoredEventsFrom({ threadId: parentThreadId, afterSequence: 0 })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.commandId === noticeCommand && stored.event.type === "message.updated",
            ),
            Stream.runHead,
          );
        expect(Option.isSome(notice)).toBe(true);
        const parked = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
        expect(parked).toHaveLength(1);
        expect(parked[0]).toMatchObject({
          id: delegated.taskId,
          threadId: parentThreadId,
          status: "waiting",
          result: null,
        });
        expect(parked[0]?.remoteChild).toBeUndefined();
        expect(parked[0]?.completionDelivery).toBeUndefined();
        expect(yield* a.intents.byTask(delegated.taskId)).toEqual(originalIntent);
        expect(yield* Ref.get(thread.launchCalls)).toEqual(originalCalls);
        expect(yield* Ref.get(thread.launched)).toBe(originalIntent.launched.threadId);
        expect(yield* Ref.get(thread.waitedFor)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a local task runs in this thread's project", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run it here.",
        target: { projectId: "project:elsewhere" },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("invalid_request");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "refuses unsolicited remote supervision before side effects and keeps the key reusable",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const forwarded: Array<string> = [];
        const a = yield* makeLaptop(
          database,
          offers,
          undefined,
          undefined,
          undefined,
          undefined,
          (toolName) => forwarded.push(toolName),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const request = {
          task: "Inspect the diff on the box.",
          target: { environmentId: box.environmentId },
          runtimeMode: "approval-required",
          clientRequestId: "supervised-remote-key",
        };
        const refused = yield* a.call("delegate_task", request);
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).toContain("invalid_request");
        expect(forwarded).toEqual([]);
        expect(yield* Ref.get(thread.launched)).toBeNull();
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          0,
        );
        const store = a.intents;
        expect(yield* store.pending).toEqual([]);
        const accepted = yield* a.call("delegate_task", {
          ...request,
          supervisionRequestedByUser: true,
        });
        expect(accepted.isError, JSON.stringify(accepted.content)).toBe(false);
        expect(forwarded.filter((name) => name === "t3_thread_launch")).toHaveLength(1);
        expect((yield* Ref.get(thread.launchedWith))?.runtimeMode).toBe("approval-required");
        const replayed = yield* a.call("delegate_task", {
          ...request,
          supervisionRequestedByUser: true,
        });
        const acceptedTask = accepted.structuredContent as { taskId: NodeId };
        expect(replayed.structuredContent).toMatchObject({ taskId: acceptedTask.taskId });
        expect(forwarded.filter((name) => name === "t3_thread_launch")).toHaveLength(1);
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("replays a legacy pending remote intent with narrower modes without new opt-in", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const link = yield* a.links.get(box.environmentId).pipe(Effect.map(Option.getOrThrow));
      const key = "legacy-pending-supervision";
      const commandId = CommandId.make(
        `command:mcp:${encodeURIComponent(parentScope.requestNamespace)}:remote-delegate:${key}`,
      );
      const request = {
        task: "Inspect the legacy task.",
        target: { environmentId: box.environmentId },
        runtimeMode: "approval-required",
        clientRequestId: key,
      };
      const store = a.intents;
      yield* store.prepare(commandId, request, {
        scope: {
          environmentId: parentScope.environmentId,
          requestNamespace: parentScope.requestNamespace,
          thread: parentScope.thread!,
        },
        environmentId: box.environmentId,
        linkedAt: DateTime.formatIso(link.linkedAt),
        label: link.label,
        launch: {
          projectId: boxProject,
          title: "Laptop parent",
          modelSelection,
          runtimeMode: "approval-required",
          message: request.task,
          clientRequestId: `delegate:${parentThreadId}:${key}`,
          delegatedFrom: {
            environmentId: laptop.environmentId,
            threadId: parentThreadId,
            title: "Laptop parent",
          },
        },
        request: {
          type: "delegated_task.remote.request",
          commandId,
          parentThreadId,
          parentRunId,
          parentNodeId: parentRootNode,
          task: request.task,
          driver: ProviderDriverKind.make("remote"),
          modelSelection,
          completionWake: "always",
        },
      });
      expect(yield* store.pending).toHaveLength(1);
      const result = yield* a.remote.delegate(
        parentScope as McpInvocationContext.McpThreadInvocationScope,
        { ...request, runtimeMode: "approval-required" },
      );
      expect(result.taskId).toBeDefined();
      const saved = yield* store.get(commandId);
      expect(saved?.taskId).toBe(result.taskId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["defect", "typed transient"] as const)(
  "recovers a follower after one %s without another launch, result, or parent wake",
  (failure) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        let waits = 0;
        let launches = 0;
        let results = 0;
        const retryStarted = yield* Deferred.make<void>();
        const resultRecorded = yield* Deferred.make<void>();
        const a = yield* makeLaptop(
          database,
          offers,
          undefined,
          undefined,
          undefined,
          (wait, input) =>
            Effect.suspend(() => {
              expect(input.untilDelegatedWorkSettled).toBe(true);
              waits++;
              if (waits === 1)
                return failure === "defect"
                  ? Effect.die("synthetic follower defect")
                  : Effect.fail(
                      new OrchestratorMcpFailure({
                        code: "orchestration_error",
                        message: "Synthetic transient wait failure.",
                      }),
                    );
              return Deferred.succeed(retryStarted, undefined).pipe(Effect.andThen(wait));
            }),
          (name) => {
            if (name === "t3_thread_launch") launches++;
          },
          undefined,
          {
            domainEvents: (events) =>
              events.pipe(
                Stream.tap((event) =>
                  Effect.gen(function* () {
                    if (event.type !== "subagent.updated" || event.payload.result === null) return;
                    results++;
                    yield* Deferred.succeed(resultRecorded, undefined);
                  }),
                ),
              ),
          },
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* a.remote.start();
        const delegated = yield* delegateToBox(a);
        yield* Deferred.await(retryStarted);
        const open = (yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]))
          .subagents[0]!;
        yield* a.remote.observe(parentScope as McpInvocationContext.McpThreadInvocationScope, open);
        yield* a.remote.observe(parentScope as McpInvocationContext.McpThreadInvocationScope, open);
        yield* Ref.set(thread.reply, "Recovered exact result.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "Recovered exact result.",
        });
        const delivered = yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );
        expect(Option.isSome(delivered) && delivered.value).toHaveLength(1);
        yield* Deferred.await(resultRecorded);
        expect(launches).toBe(1);
        expect(waits).toBe(2);
        expect(results).toBe(1);
      }),
    ).pipe(
      Effect.timeout(Duration.seconds(8)),
      Effect.provide(NodeHttpServer.layerTest),
      TestClock.withLive,
    ),
);

it.effect.each(["lost", "existing"] as const)(
  "observing an open task re-arms a %s follower without concurrent waits",
  (follower) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const lost = yield* Deferred.make<void>();
        let waits = 0;
        const a = yield* makeLaptop(database, offers, undefined, undefined, undefined, (wait) =>
          Effect.suspend(() => {
            waits++;
            return follower === "lost" && waits === 1
              ? Effect.interrupt.pipe(Effect.ensuring(Deferred.succeed(lost, undefined)))
              : wait;
          }),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* follower === "lost" ? Deferred.await(lost) : Deferred.await(thread.waitStarted);
        const open = (yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]))
          .subagents[0]!;
        yield* a.remote.observe(parentScope as McpInvocationContext.McpThreadInvocationScope, open);
        yield* a.remote.observe(parentScope as McpInvocationContext.McpThreadInvocationScope, open);
        yield* Deferred.await(thread.waitStarted);
        yield* Ref.set(thread.reply, "Observed exact result.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "Observed exact result.",
        });
        expect(waits).toBe(follower === "lost" ? 2 : 1);
      }),
    ).pipe(
      Effect.timeout(Duration.seconds(5)),
      Effect.provide(NodeHttpServer.layerTest),
      TestClock.withLive,
    ),
);

it.effect.each([
  "wrong outer thread",
  "running result run",
  "mismatched original run",
  "unattributed run",
  "terminal but unsettled",
  "incomplete final text",
] as const)(
  "retries a matching observation with $0 without false fleet completion",
  (malformation) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retryStarted = yield* Deferred.make<void>();
        const allowValidResponse = yield* Deferred.make<void>();
        let malformed = false;
        let incompleteRead = false;
        const forwardedAfterMalformed: string[] = [];
        const a = yield* makeLaptop(
          database,
          offers,
          undefined,
          undefined,
          undefined,
          (wait) =>
            wait.pipe(
              Effect.flatMap((result) =>
                Effect.gen(function* () {
                  if (!malformed) {
                    malformed = true;
                    expect(result.remoteObservation).toBeDefined();
                    switch (malformation) {
                      case "wrong outer thread":
                        return { ...result, threadId: ThreadId.make("wrong-thread") };
                      case "running result run":
                        return {
                          ...result,
                          resultRun: { runId: boxRunId, status: "running" as const },
                        };
                      case "mismatched original run":
                        return {
                          ...result,
                          remoteObservation: {
                            ...result.remoteObservation!,
                            originalRunId: RunId.make("run:wrong-task"),
                          },
                        };
                      case "unattributed run":
                        return { ...result, runId: null };
                      case "terminal but unsettled":
                        expect(result.remoteObservation?.childProgress?.hasPendingChildRuns).toBe(
                          false,
                        );
                        return { ...result, timedOut: true };
                      case "incomplete final text":
                        return result;
                    }
                  }
                  yield* Deferred.succeed(retryStarted, undefined);
                  yield* Deferred.await(allowValidResponse);
                  return result;
                }),
              ),
            ),
          (tool) => {
            if (malformed) forwardedAfterMalformed.push(tool);
          },
          undefined,
          {
            read: (read) => {
              if (malformation !== "incomplete final text" || !malformed || incompleteRead)
                return Effect.succeed(read);
              incompleteRead = true;
              return Effect.succeed({
                ...read,
                items: read.items.map((item) => ({
                  ...item,
                  textTruncated: true,
                  nextTextOffset: null,
                })),
              });
            },
          },
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "Exact settled result.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        const outcome = yield* Effect.raceFirst(
          Deferred.await(retryStarted).pipe(Effect.as("retry")),
          taskResult(a, delegated.taskId).pipe(Effect.as("false completion")),
        ).pipe(Effect.timeout(Duration.seconds(5)));
        expect(outcome).toBe("retry");
        const pending = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === delegated.taskId,
        );
        expect(pending?.result).toBeNull();
        expect(pending?.remoteChild?.stoppedThere).not.toBe(true);
        expect(yield* Ref.get(thread.stops)).toEqual([]);
        if (malformation !== "incomplete final text")
          expect(forwardedAfterMalformed).not.toContain("t3_thread_read");
        yield* Deferred.succeed(allowValidResponse, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "Exact settled result.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
);

it.effect(
  "task_status observes queued follow-up work and a failed provider start without replacing the original result",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "Original completed result.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);
        const later = {
          id: boxLaterRunId,
          threadId: delegated.remoteChild.threadId,
          ordinal: 2,
          status: "queued",
          queueHeld: false,
          modelSelection,
          requestedAt: DateTime.makeUnsafe(2_000),
          startedAt: null,
          completedAt: null,
        } as OrchestrationV2Run;
        yield* Ref.set(thread.laterRun, later);
        const pending = yield* a.call("task_status", { taskId: delegated.taskId });
        expect(pending.isError).not.toBe(true);
        expect(pending.structuredContent).toMatchObject({
          status: "completed",
          summary: "Original completed result.",
          hasPendingChildRuns: true,
          latestTerminalRunId: boxRunId,
          latestTerminalStatus: "completed",
          // The latest answer is the summary, so upstream does not repeat it.
          latestTerminalSummary: null,
          remoteObservation: {
            originalRunId: boxRunId,
            threadId: delegated.remoteChild.threadId,
            environmentId: box.environmentId,
          },
        });
        yield* Ref.set(thread.laterRun, { ...later, queueHeld: true });
        expect(
          (yield* a.call("task_status", { taskId: delegated.taskId })).structuredContent,
        ).toMatchObject({ hasPendingChildRuns: false });
        yield* Ref.set(thread.laterRun, {
          ...later,
          status: "failed",
          completedAt: DateTime.makeUnsafe(3_000),
        });
        yield* Ref.set(thread.laterReply, "Earlier partial follow-up output.");
        yield* Ref.set(thread.laterError, "The follow-up provider failed before starting.");
        const failed = yield* a.call("task_status", { taskId: delegated.taskId });
        expect(failed.isError).not.toBe(true);
        expect(failed.structuredContent).toMatchObject({
          status: "completed",
          summary: "Original completed result.",
          hasPendingChildRuns: false,
          latestTerminalRunId: boxLaterRunId,
          latestTerminalStatus: "failed",
          latestTerminalSummary: "The follow-up provider failed before starting.",
        });
        const original = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === delegated.taskId,
        );
        expect(original).toMatchObject({
          status: "completed",
          result: "Original completed result.",
        });
        const missing = yield* a.remote
          .observe(parentScope as McpInvocationContext.McpThreadInvocationScope, {
            ...original!,
            remoteChild: { ...original!.remoteChild!, runId: undefined },
          })
          .pipe(Effect.flip);
        expect(missing.message).toContain("original remote run is not attributed");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["unsupported", "unavailable", "mismatched"] as const)(
  "task_status retains stored progress and leaves terminal delivery unacknowledged when fresh progress is %s",
  (failure) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers, undefined, undefined, (read) => {
          if (failure === "unavailable")
            return Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Synthetic unavailable remote observation.",
              }),
            );
          if (failure === "unsupported") {
            const { remoteObservation: _remoteObservation, ...legacy } = read;
            return Effect.succeed(legacy);
          }
          return Effect.succeed({
            ...read,
            remoteObservation: {
              ...read.remoteObservation!,
              originalRunId: RunId.make("run:wrong-task"),
            },
          });
        });
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "Original completed result.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        const before = yield* taskResult(a, delegated.taskId);
        const status = yield* a.call("task_status", { taskId: delegated.taskId });
        expect(status.isError).toBe(false);
        expect(status.structuredContent).toMatchObject({
          status: "completed",
          summary: "Original completed result.",
          latestTerminalRunId: boxRunId,
          remoteObservation: {
            environmentId: box.environmentId,
            threadId: delegated.remoteChild.threadId,
            originalRunId: boxRunId,
            childProgress: {
              hasPendingChildRuns: false,
              latestTerminalRunId: boxRunId,
              latestTerminalStatus: "completed",
            },
          },
        });
        const after = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === delegated.taskId,
        )!;
        expect(after.result).toBe("Original completed result.");
        expect(after.completionDelivery).toEqual(before?.completionDelivery);
        expect(after.completionDelivery?.state).not.toBe("acknowledged");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("delegates worktree isolation to the destination launch defaults", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "auto");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
        isolation: "worktree",
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy).toEqual({
        type: "worktree",
        startFromOrigin: true,
      });
      expect(yield* Ref.get(thread.launched)).not.toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("retries the startup open-task scan after a defect", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          return yield* delegateToBox(before);
        }),
      );
      yield* Ref.set(thread.reply, "Recovered during startup.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      let scans = 0;
      const after = yield* makeLaptop(
        database,
        offers,
        linking,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          openTasks: (scan) =>
            Effect.suspend(() => {
              scans++;
              return scans === 1 ? Effect.die("synthetic startup scan defect") : scan;
            }),
        },
      );
      yield* after.remote.start();
      expect(yield* taskResult(after, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "Recovered during startup.",
      });
      expect(scans).toBe(2);
    }),
  ).pipe(
    Effect.timeout(Duration.seconds(8)),
    Effect.provide(NodeHttpServer.layerTest),
    TestClock.withLive,
  ),
);

it.effect(
  "recovers a failed domain subscription and follows Stop debt recorded during backoff",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const resubscribed = yield* Deferred.make<void>();
        const failSubscription = yield* Deferred.make<void>();
        let subscriptions = 0;
        const a = yield* makeLaptop(
          database,
          offers,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          {
            domainEvents: (events) =>
              Stream.suspend(() => {
                subscriptions++;
                return subscriptions === 1
                  ? Stream.unwrap(
                      Deferred.await(failSubscription).pipe(
                        Effect.as(Stream.die("synthetic domain subscription defect")),
                      ),
                    )
                  : Stream.unwrap(
                      Deferred.succeed(resubscribed, undefined).pipe(Effect.as(events)),
                    );
              }),
          },
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* a.remote.start();
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "First result stays.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);
        expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(failSubscription, undefined);
        yield* a.threads.stopDelegatedTasks({
          threadId: parentThreadId,
          commandId: CommandId.make("command:stop:after-subscription-recovery"),
        });
        yield* Deferred.await(resubscribed);
        expect(yield* stoppedThere(a, delegated.taskId, 1)).toMatchObject({
          status: "completed",
          result: "First result stays.",
        });
        expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
        expect(subscriptions).toBe(2);
      }),
    ).pipe(
      Effect.timeout(Duration.seconds(8)),
      Effect.provide(NodeHttpServer.layerTest),
      TestClock.withLive,
    ),
);

it.effect("scope shutdown interrupts a follower without re-arming or writing its result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      let waits = 0;
      let subscriptions = 0;
      let scans = 0;
      const running = yield* Effect.scoped(
        Effect.gen(function* () {
          const a = yield* makeLaptop(
            database,
            offers,
            undefined,
            undefined,
            undefined,
            (wait) => Effect.sync(() => waits++).pipe(Effect.andThen(wait)),
            undefined,
            undefined,
            {
              domainEvents: (events) =>
                Stream.suspend(() => {
                  subscriptions++;
                  return events;
                }),
              openTasks: (scan) => Effect.sync(() => scans++).pipe(Effect.andThen(scan)),
            },
          );
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          yield* a.remote.start();
          yield* delegateToBox(a);
          return yield* Effect.never;
        }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(thread.waitStarted);
      yield* Fiber.interrupt(running);
      yield* Ref.set(thread.reply, "Too late for the closed service.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* TestClock.adjust(Duration.minutes(10));
      const after = yield* makeLaptop(database, offers);
      const tasks = (yield* after.threads.getThreadRecords(parentThreadId, ["subagents"]))
        .subagents;
      expect(tasks).toHaveLength(1);
      expect(tasks[0]?.result).toBeNull();
      expect(waits).toBe(1);
      expect(subscriptions).toBe(1);
      expect(scans).toBe(1);
      expect(yield* Ref.get(thread.stops)).toEqual([]);
      expect(yield* SubscriptionRef.get(offers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["completed", "failed"] as const)(
  "CSR-F1 reconciles an already launched legacy %s result with its complete original-run text",
  (status) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
        const delegated = yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeLaptop(database, offers, linking);
            yield* linkTo(before.links, b, "full-access");
            yield* seedParent(before);
            return yield* delegateToBox(before);
          }),
        );
        const result = `${status}: ${"x".repeat(65_000)} complete`;
        yield* Ref.set(thread.reply, status === "completed" ? result : "Earlier partial reply.");
        if (status === "failed") yield* Ref.set(thread.error, result);
        yield* Ref.set(thread.laterReply, "Unrelated later run.");
        yield* Ref.set(thread.status, status);
        yield* Deferred.succeed(thread.finished, undefined);
        let waits = 0;
        const after = yield* makeLaptop(
          database,
          offers,
          linking,
          undefined,
          (read) => {
            const { remoteObservation: _, ...legacy } = read;
            return Effect.succeed(legacy);
          },
          (wait) =>
            wait.pipe(
              Effect.map(({ remoteObservation: _, ...legacy }) => {
                waits++;
                return legacy;
              }),
            ),
        );
        yield* after.remote.start();
        const completed = yield* taskResult(after, delegated.taskId).pipe(
          Effect.timeout(Duration.seconds(3)),
        );
        expect(completed).toMatchObject({ status, result });
        expect(waits).toBe(1);
        expect(
          yield* after.threads.readRemoteTaskObservation!(parentThreadId, delegated.taskId),
        ).toBeUndefined();
        const freshStatus = yield* after.call("task_status", { taskId: delegated.taskId });
        expect(freshStatus.isError).toBe(false);
        expect(freshStatus.structuredContent).toMatchObject({ status, summary: result });
        expect(freshStatus.structuredContent).not.toHaveProperty("remoteObservation");
        expect(
          yield* after.threads.readRemoteTaskObservation!(parentThreadId, delegated.taskId),
        ).toBeUndefined();
        expect(yield* Ref.get(thread.stops)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
);

it.effect.each(["original", "replacement"] as const)(
  "CSR-F1 records legacy wait failure and retains the original Stop authority on the %s link",
  (link) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
        const delegated = yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeLaptop(database, offers, linking);
            yield* linkTo(before.links, b, "full-access");
            yield* seedParent(before);
            return yield* delegateToBox(before);
          }),
        );
        const waits: Array<OrchestratorMcpThreadWaitInput> = [];
        const after = yield* makeLaptop(
          database,
          offers,
          link === "original" ? linking : undefined,
          undefined,
          undefined,
          (_wait, input) =>
            Effect.sync(() => {
              waits.push(input);
              return {
                threadId: input.threadId,
                runId: input.runId ?? null,
                status: "running" as const,
                timedOut: true,
              };
            }),
        );
        if (link === "replacement") yield* linkTo(after.links, b, "full-access");
        yield* after.remote.start();
        const failed = yield* taskResult(after, delegated.taskId).pipe(
          Effect.timeout(Duration.seconds(3)),
        );
        expect(failed?.status).toBe("failed");
        expect(failed?.remoteChild).toMatchObject({ stoppedThere: false, stopCount: 1 });
        expect(failed?.result).toMatch(/observation.*unsupported/i);
        expect(waits).toHaveLength(1);
        expect(waits[0]).toMatchObject({
          threadId: delegated.remoteChild.threadId,
          runId: boxRunId,
          timeoutMs: 50_000,
        });
        if (link === "original") {
          yield* Deferred.await(thread.interruptedOnce).pipe(Effect.timeout(Duration.seconds(8)));
          expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
        } else {
          expect(yield* Ref.get(thread.stops)).toEqual([]);
        }
        expect(waits).toHaveLength(1);
        const current = (yield* after.orchestrator.getThreadProjection(
          parentThreadId,
        )).subagents.find((task) => task.id === delegated.taskId);
        expect(current?.result).toBe(failed?.result);
        if (link === "replacement") expect(current?.remoteChild?.stoppedThere).toBe(false);
        expect(
          yield* after.threads.readRemoteTaskObservation!(parentThreadId, delegated.taskId),
        ).toBeUndefined();
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
);

it.effect(
  "a stop refused by lowered modes remains owed until the original child can be stopped",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const stopRefused = yield* Deferred.make<OrchestratorMcpFailure>();
        const stopRequests: ScopedStopInput[] = [];
        const a = yield* makeLaptop(
          database,
          offers,
          undefined,
          (error) => Deferred.succeed(stopRefused, error).pipe(Effect.asVoid),
          undefined,
          undefined,
          undefined,
          (input) => stopRequests.push(input),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);

        // The parent is lowered below the full-access thread there, then stopped.
        yield* a.orchestrator.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("command:lower:laptop-parent"),
          threadId: parentThreadId,
          runtimeMode: "approval-required",
        });
        yield* a.threads.stopDelegatedTasks({
          threadId: parentThreadId,
          commandId: CommandId.make("command:stop:laptop-parent-lowered"),
        });

        const refusal = yield* Deferred.await(stopRefused).pipe(
          Effect.timeout(Duration.seconds(10)),
          Effect.catchTags({
            TimeoutError: () =>
              Effect.die(
                "The follower did not observe a remote stop refusal while modes were lowered.",
              ),
          }),
        );
        expect(refusal.code).toBe("runtime_mode_escalation_denied");
        expect(refusal.message).toMatch(/\bfull-access\b.*approval-required/);
        const pending = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === delegated.taskId,
        )!;
        expect(pending.status).toBe("interrupted");
        expect(pending.remoteChild?.stoppedThere).not.toBe(true);
        expect(yield* Ref.get(thread.stops)).toEqual([]);
        expect(yield* a.projections.getOpenRemoteDelegatedTasks).toContainEqual({
          parentThreadId,
          taskId: delegated.taskId,
        });
        const rawStopCount = pending.remoteChild?.stopCount;
        expect(rawStopCount).toBeUndefined();
        expect(rawStopCount ?? 0).toBe(0);
        expect(Object.hasOwn(pending.remoteChild ?? {}, "stopCount")).toBe(false);
        expect(pending).toMatchObject({
          id: delegated.taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          result: "Stopped with its parent.",
          remoteChild: { ...delegated.remoteChild, runId: boxRunId },
        });
        const originalIntent = yield* a.intents.byTask(delegated.taskId);
        expect(originalIntent).toMatchObject({
          taskId: delegated.taskId,
          status: "recorded",
          envelope: {
            environmentId: box.environmentId,
            request: { parentThreadId },
            launch: { clientRequestId: "delegate:thread:laptop-parent:suite-on-box" },
          },
          launched: { threadId: pending.remoteChild!.threadId, runId: boxRunId },
        });
        yield* a.orchestrator.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("command:restore:laptop-parent"),
          threadId: parentThreadId,
          runtimeMode: "full-access",
        });
        yield* Deferred.await(thread.interruptedOnce).pipe(
          Effect.timeout(Duration.seconds(10)),
          Effect.catchTags({
            TimeoutError: () =>
              Effect.die(
                "The original remote child was not stopped after its parent's modes were restored.",
              ),
          }),
        );
        const acknowledged = yield* stoppedThere(a, delegated.taskId, null).pipe(
          Effect.timeout(Duration.seconds(10)),
          Effect.catchTags({
            TimeoutError: () =>
              Effect.die("The original remote child's stop was not durably acknowledged."),
          }),
        );
        expect(acknowledged?.remoteChild).toMatchObject({
          environmentId: box.environmentId,
          threadId: pending.remoteChild!.threadId,
          runId: boxRunId,
          stoppedThere: true,
        });
        expect(acknowledged).toMatchObject({
          id: delegated.taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          result: pending.result,
          completedAt: pending.completedAt,
        });
        expect(yield* a.intents.byTask(delegated.taskId)).toEqual(originalIntent);
        expect(acknowledged?.status).toBe("interrupted");
        expect(acknowledged?.remoteChild?.stopCount).toBeUndefined();
        expect(Object.hasOwn(acknowledged?.remoteChild ?? {}, "stopCount")).toBe(false);
        expect(stopRequests.length).toBeGreaterThanOrEqual(2);
        expect(stopRequests).toEqual(
          Array.from({ length: stopRequests.length }, () => ({
            threadId: pending.remoteChild!.threadId,
            originalRunId: boxRunId,
            taskId: delegated.taskId,
            generation: 0,
          })),
        );
        expect(yield* Ref.get(thread.interrupted)).toBe(1);
        expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
        expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
);

it.effect(
  "a task without an attributed remote run remains pending instead of using a latest reply",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        // An old reply does not identify the run belonging to this launch.
        yield* Ref.set(thread.runless, true);
        yield* Ref.set(thread.reply, "Done before it was followed.");

        const delegated = yield* delegateToBox(a);
        const task = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === delegated.taskId,
        );
        expect(task?.status).toBe("waiting");
        expect(task?.result).toBeNull();
        expect(task?.remoteChild).toBeUndefined();
        expect(yield* Ref.get(thread.waitedFor)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["pass", "hold", "hold-cancel", "hold-stop"] as const)(
  "authenticated peer admission %s preserves the reserved task's ownership",
  (verdict) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        let receivingAuth: EnvironmentAuth.EnvironmentAuth["Service"] | undefined;
        let evaluations = 0;
        const admissionInstance: ProviderInstance = {
          instanceId,
          driverKind: driver,
          continuationIdentity: { driverKind: driver, continuationKey: instanceId },
          displayName: undefined,
          enabled: true,
          snapshot: {
            getSnapshot: Effect.succeed({
              instanceId,
              driver,
              enabled: true,
              installed: true,
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-11-02T00:00:00Z",
              version: null,
              models: [
                {
                  slug: modelSelection.model,
                  name: "Synthetic admission model",
                  isCustom: false,
                  capabilities: null,
                },
              ],
              slashCommands: [],
              skills: [],
              supportsRemoteRequestEvaluation: true,
            } satisfies ServerProvider),
            refresh: Effect.die("Admission fixtures must not refresh the provider."),
            resolveMaintenance: () =>
              Effect.die("Admission fixtures must not resolve maintenance."),
            streamChanges: Stream.empty,
            applyUsageLimits: () => Effect.die("Admission fixtures must not apply usage limits."),
          },
          get orchestrationAdapter(): ProviderInstance["orchestrationAdapter"] {
            throw new Error("Admission fixtures must not start a provider session.");
          },
          get textGeneration(): ProviderInstance["textGeneration"] {
            throw new Error("Admission fixtures use their injected request evaluator.");
          },
        };
        const admissionContext = yield* AdmissionIntake.layer.pipe(
          Layer.provide(
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              getCatalogSource: (id) => (id === instanceId ? admissionInstance : undefined),
              getInstance: (id) =>
                Effect.succeed(id === instanceId ? admissionInstance : undefined),
            }),
          ),
          Layer.provide(
            RemoteAdmission.layerWithEvaluator(() =>
              Effect.sync(() => {
                evaluations++;
                return {
                  verdict: verdict === "pass" ? "pass" : "hold",
                  category: verdict === "pass" ? "none" : "risky",
                  reason: "Synthetic peer admission",
                };
              }),
            ),
          ),
          Layer.provide(
            Layer.mock(EnvironmentAuth.EnvironmentAuth)({
              listSessions: () =>
                receivingAuth === undefined
                  ? Effect.die("Receiving auth not ready")
                  : receivingAuth.listSessions(),
            }),
          ),
          Layer.provide(syntheticReceiverLayers),
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.fresh,
          Layer.build,
        );
        const intake = Context.get(admissionContext, AdmissionIntake.RemoteAdmissionIntake);
        yield* intake.updatePolicy({
          expectedRevision: "initial",
          enabled: true,
          modelSelection,
        });
        const b = yield* servePeer(
          box,
          Layer.merge(
            boxToolkitLayer(thread),
            McpHttpServer.toolkitRegistration(AdmissionCancel.toolkit, AdmissionCancel.handlers),
          ).pipe(Layer.provide(Layer.succeedContext(admissionContext))),
          Layer.empty,
          Layer.succeedContext(admissionContext),
        );
        receivingAuth = b.auth;
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        if (verdict !== "pass") {
          expect(yield* Ref.get(thread.launched)).toBeNull();
          const status = yield* a.call("task_status", { taskId: delegated.taskId });
          expect(status.structuredContent).toMatchObject({
            status: "running",
            hasPendingQuestion: false,
            waitReason: { kind: "admission", environmentId: box.environmentId },
            summary: "Awaiting owner approval in Box.",
          });
          const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
          expect(projection.subagents[0]).toMatchObject({ status: "waiting", result: null });
          expect(
            projection.messages.filter((message) =>
              message.text.includes("Awaiting owner approval in Box."),
            ),
          ).toHaveLength(1);
          const held = (yield* intake.snapshot()).pending[0]!;
          expect(held.status).toBe("held");
          if (verdict === "hold-cancel" || verdict === "hold-stop") {
            yield* a.remote.start();
            const stopped =
              verdict === "hold-cancel"
                ? yield* a.call("task_cancel", {
                    taskId: delegated.taskId,
                    clientRequestId: "withdraw-held",
                  })
                : yield* a.call("t3_thread_interrupt", {
                    threadId: parentThreadId,
                    stop: true,
                    clientRequestId: "stop-held",
                  });
            expect(stopped.isError).toBe(false);
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
              status: verdict === "hold-cancel" ? "cancelled" : "interrupted",
            });
            expect(yield* Ref.get(thread.launched)).toBeNull();
            return;
          }
          yield* intake.decide(
            { id: held.id, bindingDigest: held.bindingDigest, decision: "approve" },
            {
              sessionId: AuthSessionId.make("synthetic-owner"),
              subject: "one-time-token",
              method: "browser-session-cookie",
              scopes: new Set(AuthAdministrativeScopes),
            },
          );
        }
        yield* a.threads
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: 0,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === delegated.taskId &&
                stored.event.payload.remoteChild !== undefined,
            ),
            Stream.runHead,
            Effect.timeout(Duration.seconds(10)),
          );
        expect(yield* Ref.get(thread.launched)).not.toBeNull();
        const replayed = yield* delegateToBox(a);
        expect(replayed.taskId).toBe(delegated.taskId);
        expect(evaluations).toBe(1);
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );
        yield* Ref.set(thread.reply, "Approved task result.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "Approved task result.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
);
