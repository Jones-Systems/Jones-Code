/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
/**
 * Jones's remote delegation harness: a laptop whose real orchestrator keeps keyed
 * launch intents in its own database, and a box whose /mcp accepts send receipts and
 * serves the scoped stop and launch cancellation toolkits. Upstream's
 * peer/RemoteDelegation.test.ts and RemoteDelegationMocked.test.ts both run on it.
 */
import * as ScopedTaskStop from "./StopIngress.ts";
import { ScopedTaskStop as OwnedTaskStop } from "./StopScope.ts";
import * as LaunchCancellation from "./LaunchCancellation.ts";
import * as Access from "../../mcp/McpToolAccess.ts";
import * as InProcessMcp from "../../mcp/McpHttpServer.ts";
import * as DelegationIntents from "./IntentStore.ts";
import { acceptingSendReceipts } from "./RemoteDelegation.testkit.ts";
import * as CoreFollowUpOwner from "../orchestration/FollowUpCommandOwnerLayer.ts";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  ExecutionEnvironmentDescriptor,
  RepositoryIdentity,
} from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import {
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadWaitResult,
  type OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadWaitInput,
  type OrchestratorMcpThreadReadInput,
} from "@t3tools/contracts/orchestratorMcp";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as AdmissionIntake from "../remoteAdmissionIntegration/RemoteAdmissionIntake.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ThreadHandoff from "../../peer/handoff/ThreadHandoff.ts";
import * as HandoffImport from "../../peer/handoff/HandoffImport.ts";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpSchema from "effect/ai/McpSchema";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- The harness reads the server McpHttpServer registered; it registers nothing itself.
import * as McpServer from "effect/ai/McpServer";
import type * as Tool from "effect/ai/Tool";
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
import { layerMcpServerConfig } from "../mcp/mcpServerConfig.testkit.ts";
import { vi } from "@effect/vitest";

// A suite on this harness fails a wedged case after 30s rather than the server's 120s default,
// so a regression fails fast instead of holding its shard. Passing cases take a few seconds.
vi.setConfig({ testTimeout: 30_000 });

// The laptop's agent delegates a task to the box through a link. The box is
// its real /mcp behind real OAuth, with one thread the test finishes; the
// laptop is its real orchestrator and toolkits. The parent here wakes as it
// would for a local child.

export const laptop = descriptorOf("environment-laptop", "Laptop");
export const box = descriptorOf("environment-box", "Box", { runScopedThreadWait: true });
/** The box on a version whose thread waits name the thread's latest answer, whoever sent it. */
export const olderBox = descriptorOf("environment-box", "Box");
export const boxProject = ProjectId.make("project:box");
export const instanceId = ProviderInstanceId.make("codex");
export const driver = ProviderDriverKind.make("codex");
export const modelSelection = { instanceId, model: "gpt-5.4" };

export type LaunchedWith = Pick<
  ThreadLaunch.ThreadLaunchInput,
  "modelSelection" | "runtimeMode" | "interactionMode" | "workspaceStrategy"
>;

/** The thread the box launches for the task, which the test finishes. */
export interface TimelineEntry {
  readonly id: TurnItemId;
  readonly runId: RunId;
  readonly text: string;
  readonly type: "assistant_message" | "error";
}

export interface BoxThread {
  readonly timeline: Ref.Ref<ReadonlyArray<TimelineEntry> | null>;
  readonly pageSize: Ref.Ref<number>;
  readonly holdRefill: Ref.Ref<boolean>;
  readonly beforeTail: Ref.Ref<Effect.Effect<void>>;
  readonly beforeNextPage: Ref.Ref<Effect.Effect<void>>;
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
  /** A send there restarts the thread's run instead of starting another. */
  readonly sendRestarts: Ref.Ref<boolean>;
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
  /** While set, the box refuses every Stop with this and records none. */
  readonly stopFailure: Ref.Ref<OrchestratorMcpFailure | null>;
  readonly stopStarted: Deferred.Deferred<void>;
  readonly releaseStop: Deferred.Deferred<void>;
  /** Messages sent to the thread there after its launch, each starting a later run. */
  readonly sent: Ref.Ref<ReadonlyArray<string>>;
  /** Runs as the launch there is answered, before the laptop hears back. */
  readonly afterLaunch: Ref.Ref<Effect.Effect<void>>;
  /** The reply of the wake for the later run's delegated work. */
  readonly nestedReply: Ref.Ref<string | null>;
  /** The run the box names as that wake's answer, and the reply's run. */
  readonly nestedRunId: Ref.Ref<RunId>;
  /** The queued run started there; one wait on it then ends without it, as a timed-out wait does. */
  readonly queuedStarted: Deferred.Deferred<"started" | "promoted">;
  /** Once set, the box's thread calls go to this real orchestration. */
  readonly real: Ref.Ref<ThreadManagement.ThreadManagementService["Service"] | null>;
  /** The descriptor the box serves, once `serveBox` serves it. */
  readonly served: Ref.Ref<Ref.Ref<ExecutionEnvironmentDescriptor> | null>;
}

export const makeBoxThread = Effect.gen(function* () {
  return {
    timeline: yield* Ref.make<ReadonlyArray<TimelineEntry> | null>(null),
    pageSize: yield* Ref.make(1),
    holdRefill: yield* Ref.make(false),
    beforeTail: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    beforeNextPage: yield* Ref.make<Effect.Effect<void>>(Effect.void),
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
    sendRestarts: yield* Ref.make(false),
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
    stopFailure: yield* Ref.make<OrchestratorMcpFailure | null>(null),
    stopStarted: yield* Deferred.make<void>(),
    releaseStop: yield* Deferred.make<void>(),
    sent: yield* Ref.make<ReadonlyArray<string>>([]),
    afterLaunch: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    nestedReply: yield* Ref.make<string | null>(null),
    nestedRunId: yield* Ref.make(boxWakeRunId),
    queuedStarted: yield* Deferred.make<"started" | "promoted">(),
    real: yield* Ref.make<ThreadManagement.ThreadManagementService["Service"] | null>(null),
    served: yield* Ref.make<Ref.Ref<ExecutionEnvironmentDescriptor> | null>(null),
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

interface BoxOptions {
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly workspaceRoot?: string;
}

export const serveBox = (thread: BoxThread, options?: BoxOptions) =>
  servePeer(box, boxToolkitLayer(thread, options)).pipe(
    Effect.tap((served) => Ref.set(thread.served, served.descriptor)),
  );

export const boxRunId = RunId.make("run:box");
export const boxLaterRunId = RunId.make("run:box-later");
export const boxQueuedRunId = RunId.make("run:box-queued");
const boxWakeRunId = RunId.make("run:box-wake");
export const continuationOf = (runId: RunId) => RunId.make(`${runId}:restarted`);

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

export type ScopedStopInput = Tool.Parameters<typeof ScopedTaskStop.StopDelegatedTaskTool>;

export const boxToolkitLayer = (thread: BoxThread, options?: BoxOptions) => {
  const workspaceRoot = options?.workspaceRoot;
  const projects =
    workspaceRoot === undefined
      ? boxProjects
      : boxProjects.map((project) =>
          project.id === boxProject ? { ...project, workspaceRoot } : project,
        );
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
  let queuedStartSeen = false;
  // A box from before run-scoped waits answers a settled wait with the thread's latest
  // result, which it cannot attest to the run the wait named.
  const attestsResults = Effect.gen(function* () {
    const served = yield* Ref.get(thread.served);
    return served === null || (yield* Ref.get(served)).capabilities.runScopedThreadWait === true;
  });
  type Threads = ThreadManagement.ThreadManagementService["Service"];
  // Once `thread.real` is set, each call goes to that orchestration instead of the fakes below.
  const there = <A, E, B, F>(
    fake: Effect.Effect<A, E>,
    real: (threads: Threads) => Effect.Effect<B, F>,
  ) =>
    Ref.get(thread.real).pipe(
      Effect.flatMap((threads): Effect.Effect<A | B, E | F> =>
        threads === null ? fake : real(threads),
      ),
    );
  type Receipts = NonNullable<Threads["remoteSendReceipts"]>;
  // A real orchestration there keeps the receipts of the sends it accepts.
  const receiptsThere = (fake: Receipts): Receipts => {
    type Ports = Readonly<Record<string, unknown>>;
    const ports = Ref.get(thread.real).pipe(
      Effect.map((threads): Ports => threads?.remoteSendReceipts ?? fake),
    );
    const forward = (port: Ports | undefined, read: (ports: Ports) => Ports | undefined): Ports =>
      Object.fromEntries(
        Object.entries(port ?? {}).map(([key, value]) => [
          key,
          Effect.isEffect(value)
            ? // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Forwards each receipt port's own effect unchanged.
              Effect.flatMap(ports, (current) => (read(current) ?? port!)[key] as typeof value)
            : typeof value === "function"
              ? (...args: ReadonlyArray<unknown>) =>
                  Effect.flatMap(ports, (current) =>
                    (
                      (read(current) ?? port!)[key] as (
                        ...args: ReadonlyArray<unknown>
                      ) => Effect.Effect<unknown>
                    )(...args),
                  )
              : value,
        ]),
      );
    const linked = fake.linked as Ports | undefined;
    return {
      ...forward(fake, (current) => current),
      ...(linked === undefined
        ? {}
        : { linked: forward(linked, (current) => current.linked as Ports | undefined) }),
    } as unknown as Receipts;
  };
  // The box's own database keeps the receipts of sends its link makes, as its orchestrator does.
  const layerBoxThreads = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (base): Threads => ({
      ...base,
      ...(base.remoteSendReceipts === undefined
        ? {}
        : { remoteSendReceipts: receiptsThere(base.remoteSendReceipts) }),
      getThreadShell: (threadId) =>
        there(base.getThreadShell(threadId), (real) => real.getThreadShell(threadId)),
      getProjectThreadRecords: (input, kinds, options) =>
        there(base.getProjectThreadRecords(input, kinds, options), (real) =>
          real.getProjectThreadRecords(input, kinds, options),
        ) as never,
      getThreadRecords: (threadId, kinds, options) =>
        there(base.getThreadRecords(threadId, kinds, options), (real) =>
          real.getThreadRecords(threadId, kinds, options),
        ) as never,
      getRunCount: (threadId) =>
        there(base.getRunCount(threadId), (real) => real.getRunCount(threadId)),
      waitForThread: (input) =>
        there(base.waitForThread(input), (real) => real.waitForThread(input)),
      getTimelinePage: (threadId, options) =>
        there(base.getTimelinePage(threadId, options), (real) =>
          real.getTimelinePage(threadId, options),
        ),
      getMessagesById: (threadId, ids) =>
        there(Effect.succeed(new Map()), (real) => real.getMessagesById(threadId, ids)),
      interruptThread: (input) =>
        there(base.interruptThread(input), (real) => real.interruptThread(input)),
      dispatch: (command) =>
        there(base.dispatch(command), (real) =>
          recordStop(command.commandId, "thread.stop").pipe(
            Effect.when(Effect.succeed(command.type === "thread.stop")),
            Effect.andThen(real.dispatch(command)),
          ),
        ),
      stopDelegatedTasks: (input) =>
        there(base.stopDelegatedTasks(input), (real) =>
          recordStop(input.commandId, "delegated-tasks").pipe(
            Effect.andThen(real.stopDelegatedTasks(input)),
          ),
        ),
      sendToThread: (input) => there(base.sendToThread(input), (real) => real.sendToThread(input)),
    })),
  ).pipe(
    Layer.provide(
      Layer.unwrap(
        Effect.map(SqlClient.SqlClient, (sql) => boxThreadsWith(acceptingSendReceipts(sql))),
      ),
    ),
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
          if (input.runId === boxQueuedRunId) {
            if ((yield* Deferred.await(thread.queuedStarted)) === "promoted") {
              yield* Deferred.await(thread.laterFinished);
              return {
                threadId: input.threadId,
                run: { id: boxQueuedRunId, status: "completed" } as OrchestrationV2Run,
                resultRun: { id: boxLaterRunId, status: "completed" } as OrchestrationV2Run,
                ...((yield* attestsResults)
                  ? { resultForRunId: input.delegatedResultForRunId }
                  : {}),
                timedOut: false,
              };
            }
            if (queuedStartSeen) return yield* Effect.never;
            queuedStartSeen = true;
            return {
              threadId: input.threadId,
              run: { id: boxQueuedRunId, status: "running" } as OrchestrationV2Run,
              timedOut: true,
            };
          }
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
              const wake = (yield* Ref.get(thread.nestedReply)) !== null;
              return {
                threadId: input.threadId,
                run: { id: boxLaterRunId, status: "completed" } as OrchestrationV2Run,
                timedOut: Option.isNone(settled),
                ...(Option.isSome(settled)
                  ? {
                      resultRun: {
                        id: wake ? yield* Ref.get(thread.nestedRunId) : boxQueuedRunId,
                        status: "completed",
                      } as OrchestrationV2Run,
                      ...((yield* attestsResults)
                        ? { resultForRunId: input.delegatedResultForRunId }
                        : {}),
                    }
                  : {}),
              };
            }
            const queued =
              Option.isSome(laterDone) &&
              input.untilDelegatedWorkSettled === true &&
              (yield* Ref.get(thread.queuedReply)) !== null;
            // The wake for the later run's delegated work answers a settled wait.
            const woke =
              Option.isSome(laterDone) &&
              input.untilDelegatedWorkSettled === true &&
              (yield* Ref.get(thread.nestedReply)) !== null;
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
              ...(woke
                ? {
                    resultRun: {
                      id: yield* Ref.get(thread.nestedRunId),
                      status: "completed",
                    } as OrchestrationV2Run,
                  }
                : queued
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
                    ...((yield* attestsResults)
                      ? { resultForRunId: input.delegatedResultForRunId }
                      : {}),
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
            options.beforePosition !== undefined &&
            options.beforePosition < Number.MAX_SAFE_INTEGER
          ) {
            yield* Ref.getAndSet(thread.beforeNextPage, Effect.void).pipe(Effect.flatten);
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
          const wakeReply = yield* Ref.get(thread.nestedReply);
          const wakeRunId = yield* Ref.get(thread.nestedRunId);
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
            ...(wakeReply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:wake-reply"),
                    runId: wakeRunId,
                    text: wakeReply,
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
              : {
                  runId: boxLaterRunId,
                  status: "running" as const,
                  delivery: (yield* Ref.get(thread.sendRestarts))
                    ? ("restarted" as const)
                    : ("started" as const),
                };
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
            const refused = yield* Ref.get(thread.stopFailure);
            if (refused !== null) return yield* refused;
            // A real orchestration there runs its own writer for the linked task's Stop.
            // Its link proof is StopIngress's to test; this box's thread has no link origin.
            const real = yield* Ref.get(thread.real);
            if (real !== null) {
              // oxlint-disable-next-line effecttsgo/global-json-in-effect -- The decoded tool input is plain JSON data.
              const commandId = CommandId.make(`command:linked-task-stop:${JSON.stringify(input)}`);
              yield* recordStop(commandId, "thread.stop");
              yield* real
                .dispatch({ type: "thread.stop", commandId, threadId: input.threadId })
                .pipe(
                  Effect.provideService(OwnedTaskStop, {
                    kind: "linked",
                    originalRunId: input.originalRunId,
                    verify: () => Effect.succeed(true),
                  }),
                  Effect.orDie,
                );
              yield* recordStop(commandId, "delegated-tasks");
              return {
                state: "accepted",
                threadId: input.threadId,
                originalRunId: input.originalRunId,
                taskId: input.taskId,
                generation: input.generation,
              } as const;
            }
            const projection = yield* projectionOf(input.threadId);
            if (
              (yield* Ref.get(thread.gone)) ||
              !projection?.runs.some(({ id }) => id === input.originalRunId)
            )
              return yield* new OrchestratorMcpFailure({
                code: "thread_not_found",
                message: "No bound run",
              });
            // oxlint-disable-next-line effecttsgo/global-json-in-effect -- The decoded tool input is plain JSON data.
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
    McpHttpServer.layerThreadToolkit,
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
          refreshWorkspaceSnapshot: () => Effect.succeed([boxClaude]),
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
            Effect.succeed(Option.fromUndefinedOr(projects.find((project) => project.id === id))),
          // More than a page, so finding the project with this repository pages.
          listPage: ({ cursor, limit }) =>
            Effect.succeed({
              projects: projects.slice(cursor, cursor + limit),
              nextCursor: cursor + limit < projects.length ? cursor + limit : null,
            }),
          workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
        }),
      ),
      Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    )
    .pipe(
      Layer.provide(
        ServerSettings.layerTest(
          options?.defaultThreadEnvMode === undefined
            ? {}
            : { defaultThreadEnvMode: options.defaultThreadEnvMode },
        ),
      ),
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
export const boxClaude: ServerProvider = {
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
export const makeLaptop = (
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
    /** Runs after the link check and before the Stop itself is sent. */
    readonly beforeScopedStop?: Effect.Effect<void>;
    /** What the box advertises, as an older or upgraded box would. */
    readonly capabilities?: (
      result: OrchestratorMcpCapabilitiesResult,
    ) => OrchestratorMcpCapabilitiesResult;
    /** Runs as each follow attempt here starts, on its follower's fiber. */
    readonly beforeFollow?: Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
    readonly beforeLaunchLookup?: Effect.Effect<void>;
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
      recoveryHooks?.afterScopedStop === undefined &&
      recoveryHooks?.beforeScopedStop === undefined &&
      recoveryHooks?.capabilities === undefined &&
      recoveryHooks?.beforeLaunchLookup === undefined
        ? PeerForwarding.layer
        : Layer.effect(
            PeerForwarding.PeerForwarding,
            Effect.gen(function* () {
              const forwarding = yield* PeerForwarding.PeerForwarding;
              const call: typeof forwarding.call = (scope, tool, environmentId, input, options) => {
                observeForwardedCall?.(tool.name);
                const forwarded = forwarding.call(scope, tool, environmentId, input, options);
                if (
                  tool.name === "t3_delegated_launch_lookup" &&
                  recoveryHooks?.beforeLaunchLookup !== undefined
                )
                  return recoveryHooks.beforeLaunchLookup.pipe(Effect.andThen(forwarded));
                const advertise = recoveryHooks?.capabilities;
                if (tool.name === "orchestrator_capabilities" && advertise !== undefined)
                  return forwarded.pipe(
                    Effect.map((result) => advertise(result as never) as never),
                  );
                if (tool.name !== "t3_delegated_task_stop") return forwarded;
                observeStopCall?.(input as ScopedStopInput);
                return (recoveryHooks?.beforeScopedStop ?? Effect.void).pipe(
                  Effect.andThen(forwarded),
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
    const layerHere = Layer.merge(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerThreadToolkit,
    ).pipe(
      Layer.provide(Layer.merge(layerMcpServerConfig, Layer.mock(ThreadSearch.ThreadSearch)({}))),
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
        Effect.gen(function* () {
          // This in-process caller receives the result when callTool succeeds.
          const afterReply: Array<Effect.Effect<void>> = [];
          const result = yield* server.callTool({ name, arguments: args }).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, {
              ...scope,
              afterResponseSent:
                scope.afterResponseSent ??
                ((work) =>
                  Effect.sync(() => {
                    afterReply.push(work);
                  })),
            }),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );
          if (!result.isError) yield* Effect.all(afterReply, { discard: true });
          return result;
        }),
    };
  });

export const parentThreadId = ThreadId.make("thread:laptop-parent");
export const parentRunId = RunId.make("run:laptop-parent");
export const parentRootNode = NodeId.make("node:laptop-parent:root");
const parentSessionId = ProviderSessionId.make("native-session:laptop-parent");
export const parentScope: McpInvocationContext.McpThreadInvocationScope = {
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

export const makeParentRegistry = McpSessionRegistry.layer.pipe(
  Layer.provide(NodeCrypto.layer),
  Layer.provide(
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(laptop.environmentId),
      getDescriptor: Effect.die("The fixture only needs the environment ID"),
    }),
  ),
  Layer.provideMerge(NodeHttpServer.layerTest),
);
export const issueParentScope = Effect.fn("test.issueParentScope")(function* () {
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
export const seedParent = (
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

export const delegateToBox = (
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
export const taskResult = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  taskId: NodeId,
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
          stored.event.payload.result !== null,
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

export const captureThreadReads = (
  nativeFetch: typeof globalThis.fetch,
  /**
   * Returning true fails the read as an unavailable box (503).
   * Returning a string refuses the read with JSON-RPC -32602 carrying that message.
   */
  dropRead?: (input: OrchestratorMcpThreadReadInput) => boolean | string | undefined,
) => {
  const reads: Array<OrchestratorMcpThreadReadInput> = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
    if (body?.startsWith("{")) {
      const rpc: {
        id?: unknown;
        method?: string;
        params?: { name?: string; arguments?: OrchestratorMcpThreadReadInput };
      } = JSON.parse(body);
      if (
        rpc.method === "tools/call" &&
        rpc.params?.name === "t3_thread_read" &&
        rpc.params.arguments !== undefined
      ) {
        reads.push(rpc.params.arguments);
        const outcome = dropRead?.(rpc.params.arguments);
        if (outcome === true) {
          return Promise.resolve(new Response(null, { status: 503 }));
        }
        if (typeof outcome === "string") {
          return Promise.resolve(
            Response.json({
              jsonrpc: "2.0",
              id: rpc.id,
              error: { code: -32602, message: outcome },
            }),
          );
        }
      }
    }
    return nativeFetch(input, init);
  };
  return { reads, fetch };
};

/** As `captureThreadReads`, for a box from before `beforePosition`, which refuses such a read. */
export const captureOlderBoxReads = (nativeFetch: typeof globalThis.fetch) => {
  const { reads, fetch: served } = captureThreadReads(nativeFetch);
  const fetch: typeof globalThis.fetch = (input, init) => {
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
    if (body?.startsWith("{")) {
      const rpc: {
        id?: unknown;
        params?: { name?: string; arguments?: OrchestratorMcpThreadReadInput };
      } = JSON.parse(body);
      if (
        rpc.params?.name === "t3_thread_read" &&
        rpc.params.arguments?.beforePosition !== undefined
      ) {
        return Promise.resolve(
          Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            error: {
              code: -32602,
              message: `Invalid parameters for tool 't3_thread_read': Unknown argument "beforePosition". Accepted arguments: afterPosition, limit, view.`,
            },
          }),
        );
      }
    }
    return served(input, init);
  };
  return { reads, fetch };
};

/**
 * Upstream's laptop: its links from before a restart, and an effect each follow
 * attempt here runs first, on its follower's fiber.
 */
export const makeLaptopWithFollowHook = (
  database: Context.Context<SqlClient.SqlClient>,
  offers: SubscriptionRef.SubscriptionRef<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >,
  kept?: Context.Context<Layer.Success<ReturnType<typeof layerLinkingEnvironment>>>,
  beforeFollow?: Effect.Effect<void, Orchestrator.OrchestratorV2Error>,
) =>
  makeLaptop(
    database,
    offers,
    kept,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    beforeFollow === undefined ? undefined : { beforeFollow },
  );

/** A box serving one thread, linked from a laptop whose parent is mid-turn. */
export const setupDelegation = (options?: {
  readonly access?: AuthMcpClientAccess;
  readonly parentModelSelection?: ModelSelection;
  readonly startRemote?: boolean;
  readonly box?: BoxOptions;
}) =>
  Effect.gen(function* () {
    const thread = yield* makeBoxThread;
    const b = yield* serveBox(thread, options?.box);
    const offers = yield* SubscriptionRef.make<
      ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
    >([]);
    const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
    const a = yield* makeLaptop(database, offers);
    if (options?.startRemote) yield* a.remote.start();
    yield* linkTo(a.links, b, options?.access ?? "full-access");
    yield* seedParent(a, options?.parentModelSelection);
    return { thread, b, offers, database, a };
  });
