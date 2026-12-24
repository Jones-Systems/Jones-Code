/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { DispatcherSlotService } from "../dispatcher/DispatcherSlotService.ts";
import { legacyCapabilities } from "../remoteAdmissionOrigin/capabilities.testkit.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  DISPATCHER_SLOT_VERSION,
  DispatcherSlotError,
  type DispatcherSlotState,
} from "@t3tools/contracts/jones/dispatcher";
import type { RemoteTaskSendProof } from "@t3tools/contracts/jones/remoteTaskObservation";
import { managedPolicyDeniedMessage } from "@t3tools/contracts/managedPolicy";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { SourceControlCloneRepositoryInput } from "@t3tools/contracts/sourceControl";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ThreadHandoff from "../../peer/handoff/ThreadHandoff.ts";
import * as HandoffImport from "../../peer/handoff/HandoffImport.ts";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as SupersededTerminalTrace from "../orchestration/SupersededTerminalTrace.ts";
import { acceptingSendReceipts } from "../remoteDelegation/RemoteDelegation.testkit.ts";
import { SendCommit } from "../orchestration/RemoteSendReceiptStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerLinkRequests from "../../peer/PeerLinkRequests.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../../peer/PeerLinks.testkit.ts";
import type { ProjectionTimelinePageOptions } from "../../orchestration-v2/ProjectionStore.ts";
import * as TestClock from "effect/testing/TestClock";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const boxThread = ThreadId.make("thread:box-auto");
const boxRun = RunId.make("run:box-auto");

/** What B's thread service was asked to do. */
interface Seen {
  readonly sends: ReadonlyArray<ThreadManagement.ThreadManagementSendInput>;
  readonly sendProofs: ReadonlyArray<RemoteTaskSendProof>;
  readonly waits: ReadonlyArray<ThreadManagement.ThreadManagementWaitInput>;
  readonly reads: ReadonlyArray<ProjectionTimelinePageOptions>;
  readonly launches: ReadonlyArray<ThreadLaunch.ThreadLaunchInput>;
  readonly projects: ReadonlyArray<ProjectService.ProjectCreateInput>;
  readonly clones: ReadonlyArray<SourceControlCloneRepositoryInput>;
  /** Commands dispatched and delegated-task stops, as `<type> <threadId>`. */
  readonly stops: ReadonlyArray<string>;
}
const nothingSeen: Seen = {
  sends: [],
  sendProofs: [],
  waits: [],
  reads: [],
  launches: [],
  projects: [],
  clones: [],
  stops: [],
};

/** The box user's own thread, which no link started. */
const usersThread = ThreadId.make("thread:box-users-own");

/**
 * B's threads: one `auto` thread in `boxProject` that the laptop's link
 * started, whose run finishes on the third wait, and the box user's own.
 * Every send and wait is recorded. A linked send is accepted as the box's
 * orchestrator accepts one: its receipt is kept in the box's own database.
 */
const boxThreads = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>) =>
  Layer.unwrap(
    Effect.map(SqlClient.SqlClient, (sql) =>
      boxThreadsWith(seen, linkSession, acceptingSendReceipts(sql)),
    ),
  );
const boxThreadsWith = (
  seen: Ref.Ref<Seen>,
  linkSession: Ref.Ref<string>,
  receipts: ReturnType<typeof acceptingSendReceipts>,
) => {
  const base = { ...liveThreadShell(boxThread, { runtimeMode: "auto" }), projectId: boxProject };
  const linked = Ref.get(linkSession).pipe(
    Effect.map((sessionId) => ({ ...base, linkOrigin: { sessionId, label: "T3 Code · Laptop" } })),
  );
  const users = { ...liveThreadShell(usersThread, { runtimeMode: "auto" }), projectId: boxProject };
  const run = (status: OrchestrationV2Run["status"]): OrchestrationV2Run => ({
    id: boxRun,
    threadId: boxThread,
    ordinal: 1,
    providerInstanceId: base.providerInstanceId,
    modelSelection: base.modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make("message:box-auto"),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: base.createdAt,
    startedAt: base.createdAt,
    completedAt: status === "completed" ? base.updatedAt : null,
    checkpointId: null,
    contextHandoffId: null,
  });
  const shellOf = (threadId: ThreadId): Effect.Effect<OrchestrationV2ThreadShell | null> =>
    threadId === boxThread ? linked : Effect.succeed(threadId === usersThread ? users : null);
  const projectionOf = (threadId: ThreadId) =>
    shellOf(threadId).pipe(
      Effect.flatMap((shell) =>
        shell === null
          ? Effect.die(`Unexpected fixture thread ${threadId}`)
          : Effect.succeed({ ...idleThreadProjection(shell), runs: [run("running")] }),
      ),
    );
  return Layer.mock(ThreadManagement.ThreadManagementService)({
    remoteSendReceipts: receipts.remoteSendReceipts,
    getThreadShell: shellOf,
    getProjectThreadRecords: (input) => projectionOf(input.threadId),
    getThreadRecords: (threadId) => projectionOf(threadId),
    getRunCount: () => Effect.succeed(1),
    getTimelinePage: (_threadId, options) =>
      Ref.update(seen, (current) => ({ ...current, reads: [...current.reads, options] })).pipe(
        Effect.as({ items: [], totalItems: 0, hasMore: false, hasEarlier: false }),
      ),
    listProjectThreads: () => linked.pipe(Effect.map((shell) => [shell] as never)),
    listActiveThreadPage: () =>
      linked.pipe(Effect.map((shell) => ({ threads: [shell], total: 1 }) as never)),
    getShellSnapshot: () => linked.pipe(Effect.map((shell) => ({ threads: [shell] }) as never)),
    sendToThread: (input) =>
      Effect.gen(function* () {
        const shell = yield* shellOf(input.threadId);
        if (shell === null) return yield* Effect.die(`The box has no thread ${input.threadId}`);
        const capture = yield* SendCommit;
        const threadCreatedAt = capture?.expectedThreadCreatedAt;
        yield* Ref.update(seen, (current) => ({ ...current, sends: [...current.sends, input] }));
        const result = yield* receipts.accept(
          shell.createdAt,
          { runId: boxRun, status: "running", delivery: "started" },
          capture === undefined || threadCreatedAt === undefined
            ? Effect.void
            : Ref.update(seen, (current) => ({
                ...current,
                sendProofs: [
                  ...current.sendProofs,
                  {
                    clientRequestId: capture.clientRequestId,
                    requestDigest: capture.requestDigest,
                    threadCreatedAt,
                  },
                ],
              })),
        );
        return {
          run: { id: result.runId, status: result.status },
          delivery: result.delivery,
        } as never;
      }),
    dispatch: (command) =>
      Ref.update(seen, (current) => ({
        ...current,
        stops: [
          ...current.stops,
          `${command.type} ${"threadId" in command ? command.threadId : ""}`,
        ],
      })).pipe(
        // The stop asks the provider to interrupt the thread's running turn.
        Effect.as({
          sequence: 0,
          storedEvents: [
            {
              sequence: 1,
              commandId: command.commandId,
              event: {
                type: "turn-item.updated",
                runId: boxRun,
                payload: {
                  type: "run_interrupt_request",
                  providerTurnId: "provider-turn:box-auto",
                },
              },
            },
          ],
        } as never),
      ),
    stopDelegatedTasks: (input) =>
      Ref.update(seen, (current) => ({
        ...current,
        stops: [...current.stops, `delegated-tasks.stop ${input.threadId}`],
      })),
    waitForThread: (input) =>
      Ref.update(seen, (current) => ({ ...current, waits: [...current.waits, input] })).pipe(
        Effect.as({
          threadId: input.threadId,
          run: run("completed"),
          timedOut: false,
          ...(input.delegatedResultForRunId === undefined
            ? {}
            : { blockingQuestions: { resumeToken: "[]", requests: [] } }),
        }),
      ),
  });
};

/** B launches whatever it is asked to, and records it. */
const boxLaunches = (seen: Ref.Ref<Seen>) =>
  Layer.mock(ThreadLaunch.ThreadLaunchService)({
    launch: (input) =>
      Ref.update(seen, (current) => ({ ...current, launches: [...current.launches, input] })).pipe(
        Effect.as({
          threadId: input.threadId,
          projection: {
            thread: {
              id: input.threadId,
              projectId: input.projectId,
              modelSelection: input.modelSelection,
              title: input.title,
            },
            runs: [],
          },
          resumed: false,
        } as unknown as ThreadLaunch.ThreadLaunchResult),
      ),
  });

/** B clones and registers whatever it is asked to, and records it. */
const boxProjects = (seen: Ref.Ref<Seen>) =>
  Layer.merge(
    Layer.mock(ProjectService.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === boxProject
            ? Option.some({
                id,
                title: "t3code",
                workspaceRoot: "/box/t3code",
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-10-18T00:00:00.000Z",
                updatedAt: "2026-10-18T00:00:00.000Z",
                deletedAt: null,
              })
            : Option.none(),
        ),
      create: (input) =>
        Ref.update(seen, (current) => ({
          ...current,
          projects: [...current.projects, input],
        })).pipe(
          Effect.as({
            id: input.projectId,
            title: input.title,
            workspaceRoot: input.workspaceRoot,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-10-18T00:00:00.000Z",
            updatedAt: "2026-10-18T00:00:00.000Z",
            deletedAt: null,
          }),
        ),
    }),
    Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
      cloneRepository: (input) =>
        Ref.update(seen, (current) => ({ ...current, clones: [...current.clones, input] })).pipe(
          Effect.as({
            cwd: input.destinationPath,
            remoteUrl: "https://github.com/pingdotgg/t3code.git",
            repository: null,
          }),
        ),
    }),
  );

const unreachedPort = () =>
  Effect.die(new Error("No orchestrator runs here; its remote command ports are never reached."));
/**
 * Toolkits capture the orchestrator only as they are built. Neither environment's
 * threads are an orchestrator's here, so these ports fail fast if a test ever reaches them.
 */
const noOrchestratorPorts: Pick<
  Orchestrator.OrchestratorV2Shape,
  "remoteSendReceipts" | "followUpCommandOwner" | "recoverUsageLimitObligations"
> = {
  recoverUsageLimitObligations: Effect.void,
  remoteSendReceipts: {
    available: Effect.succeed(false),
    lookup: unreachedPort,
    withSendCommit: unreachedPort,
    pruneBefore: unreachedPort,
    guardPreparation: unreachedPort,
  },
  followUpCommandOwner: {
    inParentTransaction: unreachedPort,
    assertParentCaller: unreachedPort,
    dispatch: unreachedPort,
  },
};

/**
 * The orchestrator and project toolkits on B's real `/mcp`, behind its real
 * OAuth. `linkSession` is filled in once A links, so B's fixture thread reads
 * as one that link started.
 */
const fixtureDispatcher = (host: string) => {
  const state = (revision: number): DispatcherSlotState => ({
    slot: "primary",
    revision,
    binding:
      revision === 0
        ? null
        : {
            threadId: ThreadId.make(host + "-dispatcher"),
            projectId: boxProject,
            threadCreatedAt: "2026-01-01",
            updatedAt: "2026-01-01",
          },
    previousThreadId: null,
    status: revision === 0 ? "unbound" : "ready",
    modelSummary: null,
  });
  return Layer.effect(
    DispatcherSlotService,
    Effect.gen(function* () {
      const current = yield* Ref.make(state(0));
      const requests = new Map<string, DispatcherSlotState>();
      return DispatcherSlotService.of({
        get: Ref.get(current),
        observeDegradation: () => Effect.void,
        observeRuns: Effect.void,
        autoRotateIfDue: Effect.void,
        observeEvent: () => Effect.void,
        beginTool: () => Effect.undefined,
        finishTool: () => Effect.void,
        getFailoverOrder: Effect.succeed(null),
        setFailoverOrder: () => Effect.die("Unexpected fixture failover write"),
        bind: () => Effect.die("Unexpected fixture bind"),
        subscribe: Stream.empty,
        rotate: ({ clientRequestId, expectedRevision }) =>
          Effect.gen(function* () {
            const replay = requests.get(clientRequestId);
            if (replay) return replay;
            const revision = (yield* Ref.get(current)).revision;
            if (expectedRevision !== undefined && expectedRevision !== revision)
              return yield* new DispatcherSlotError({ code: "revision_conflict" });
            const next = state(revision + 1);
            requests.set(clientRequestId, next);
            yield* Ref.set(current, next);
            return next;
          }),
      });
    }),
  );
};

const serveBox = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>, withDispatcher = false) => {
  const dispatcher = fixtureDispatcher("box");
  return servePeer(
    box,
    Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit.pipe(
        Layer.provide(withDispatcher ? dispatcher : Layer.empty),
      ),
      ...(withDispatcher
        ? [McpHttpServer.layerDispatcherToolkit.pipe(Layer.provide(dispatcher))]
        : []),
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerThreadToolkit,
    )
      .pipe(
        Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
        Layer.provide(NodeCrypto.layer),
        // Its threads keep linked-send receipts in the same database as the toolkits' state.
        Layer.provide(boxThreads(seen, linkSession)),
        // The box's own database, where its toolkits keep continuity, task, goal and launch state.
        Layer.provide(CommandReceiptStore.layer.pipe(Layer.provideMerge(Sqlite.layerMemory))),
        // No orchestrator runs on the box; its threads are this fixture's, so neither is reached.
        Layer.provide(
          Layer.mock(EventSink.EventSinkV2)({
            supersededTerminalTrace: SupersededTerminalTrace.make(),
          }),
        ),
        Layer.provide(Layer.mock(Orchestrator.OrchestratorV2)(noOrchestratorPorts)),
      )
      .pipe(
        Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
        Layer.provide(Layer.mock(ThreadImportService.ThreadImportService)({})),
        Layer.provide(boxLaunches(seen)),
        Layer.provide(
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
          }),
        ),
        Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
        Layer.provide(boxProjects(seen)),
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-forwarding-box-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
        Layer.provide(NodeServices.layer),
        Layer.provide(
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        ),
        Layer.provide(
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
        ),
        Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
        Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
        Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
      ),
  );
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "peer-forwarding-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "peer-forwarding-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/**
 * Environment A: its own orchestrator toolkit with forwarding, and a thread
 * caller whose modes the test picks. Its local threads never matter here.
 */
const makeLaptop = Effect.gen(function* () {
  const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  const layerHere = Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerDispatcherToolkit,
    McpHttpServer.layerProjectRegistration,
    McpHttpServer.layerThreadToolkit,
  ).pipe(
    Layer.provide(fixtureDispatcher("laptop")),
    Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
    Layer.provide(Layer.mock(ThreadLaunch.ThreadLaunchService)({})),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/projects" }),
    ),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({})),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-forwarding-laptop-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(NodeServices.layer),
    Layer.provide(PeerForwarding.layer),
    // Launch receipts, like the toolkits' other state, live in the laptop's one database.
    Layer.provide(CommandReceiptStore.layer),
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(NodeCrypto.layer),
    Layer.provideMerge(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId) =>
          Effect.succeed(
            threadId === ThreadId.make("thread:laptop-from-desk")
              ? {
                  ...liveThreadShell(threadId, { runtimeMode: "full-access" }),
                  // Work another environment's link started on this laptop.
                  linkOrigin: { sessionId: "session:desk", label: "T3 Code · Desk" },
                }
              : liveThreadShell(
                  threadId,
                  threadId === ThreadId.make("thread:laptop-plan")
                    ? { runtimeMode: "full-access", interactionMode: "plan" }
                    : { runtimeMode: "full-access" },
                ),
          ),
        getProjectThreadRecords: ({ threadId }) =>
          Effect.succeed(
            idleThreadProjection(liveThreadShell(threadId, { runtimeMode: "full-access" })),
          ),
        // Before a send there, forwarding reads the caller's tasks: a finished one there
        // would make the send a follow-up. No thread here delegated to the box.
        getThreadRecords: (threadId) =>
          Effect.succeed(
            idleThreadProjection(liveThreadShell(threadId, { runtimeMode: "full-access" })),
          ),
      }),
    ),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        ServerSettings.layerTest(),
        // Its local threads never matter here, so no orchestrator runs.
        Layer.mock(EventSink.EventSinkV2)({
          supersededTerminalTrace: SupersededTerminalTrace.make(),
        }),
        Layer.mock(Orchestrator.OrchestratorV2)(noOrchestratorPorts),
        // No thread here delegated to the box, so a send there is no follow-up.
        Layer.mock(RemoteDelegation.RemoteDelegation)({
          followUp: (_scope, _environmentId, _request, sent) => Effect.succeed(sent),
        }),
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
        Layer.merge(
          Layer.mock(ThreadImportService.ThreadImportService)({}),
          Layer.merge(
            Layer.mock(ThreadHandoff.ThreadHandoff)({}),
            Layer.mock(HandoffImport.HandoffImport)({}),
          ),
        ),
      ),
    ),
    Layer.fresh,
  );
  const here = yield* Layer.build(layerHere);
  const server = Context.get(here, McpServer.McpServer);
  const scopeOf = (
    caller: string,
    capabilities: ReadonlySet<McpInvocationContext.McpCapability> = new Set(["orchestration"]),
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: laptop.environmentId,
    requestNamespace: `provider-session:${caller}`,
    thread: {
      threadId: ThreadId.make(caller),
      providerSessionId: `provider-session:${caller}`,
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities,
    issuedAt: 1,
  });
  const call = (
    caller: string,
    name: string,
    args: Record<string, unknown>,
    capabilities?: ReadonlySet<McpInvocationContext.McpCapability>,
  ) =>
    server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeOf(caller, capabilities),
        ),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
  const callAsClient = (name: string, args: Record<string, unknown>) =>
    server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...scopeOf("outside-client"),
        requestNamespace: "client:session-1",
        thread: undefined,
        client: { sessionId: "session-1", label: "claude.ai", access: "read-only" },
      }),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );
  return { links: Context.get(linking, PeerLinks.PeerLinks), call, callAsClient };
});

const failureOf = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

it.effect("reads and rotates Dispatcher locally and on a versioned linked host", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* makeLaptop;
      const local = yield* a.callAsClient("t3_dispatcher_get", {});
      expect(local.structuredContent).toMatchObject({ status: "unbound", revision: 0 });
      const localArgs = { clientRequestId: "local-rotate", expectedRevision: 0 };
      const refused = yield* a.callAsClient("t3_dispatcher_rotate", localArgs);
      expect(failureOf(refused)).toMatchObject({ code: "capability_denied" });
      const localRotate = yield* a.call("thread:laptop-full", "t3_dispatcher_rotate", localArgs);
      expect(localRotate.structuredContent).toMatchObject({
        revision: 1,
        binding: { threadId: "laptop-dispatcher" },
      });

      const remoteArgs = {
        environmentId: box.environmentId,
        clientRequestId: "linked-rotate",
        expectedRevision: 0,
      };
      const newer = yield* serveBox(yield* Ref.make(nothingSeen), yield* Ref.make(""), true);
      yield* linkTo(a.links, newer, "full-access");
      const advertised = yield* a.callAsClient("orchestrator_capabilities", {
        environmentId: box.environmentId,
      });
      expect(advertised.structuredContent).toMatchObject({
        features: { dispatcherSlotVersion: DISPATCHER_SLOT_VERSION },
      });
      const peer = yield* a.call("thread:laptop-full", "t3_dispatcher_rotate", remoteArgs);
      expect(peer.structuredContent).toMatchObject({
        revision: 1,
        binding: { threadId: "box-dispatcher" },
      });
      const replay = yield* a.call("thread:laptop-full", "t3_dispatcher_rotate", remoteArgs);
      expect(replay.structuredContent).toEqual(peer.structuredContent);
      const read = yield* a.callAsClient("t3_dispatcher_get", { environmentId: box.environmentId });
      expect(read.structuredContent).toEqual(peer.structuredContent);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses Dispatcher calls to a linked host without the capability", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* makeLaptop;
      const older = yield* serveBox(yield* Ref.make(nothingSeen), yield* Ref.make(""));
      yield* linkTo(a.links, older, "full-access");
      const environmentId = box.environmentId;
      for (const result of [
        yield* a.callAsClient("t3_dispatcher_get", { environmentId }),
        yield* a.call("thread:laptop-full", "t3_dispatcher_rotate", {
          environmentId,
          clientRequestId: "linked-unsupported",
        }),
      ]) {
        expect(failureOf(result)).toMatchObject({
          code: "capability_denied",
          message: expect.stringContaining("Dispatcher slots"),
        });
      }
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("an agent here works on a linked environment's threads within its own modes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

      const listed = yield* a.call("thread:laptop-full", "t3_environment_links", {});
      expect(listed.structuredContent).toMatchObject({
        environmentId: laptop.environmentId,
        links: [
          { environmentId: box.environmentId, label: "Box", status: "reachable", access: "auto" },
        ],
      });

      const threads = yield* a.call("thread:laptop-full", "t3_thread_list", {
        environmentId: box.environmentId,
        projectId: boxProject,
      });
      expect(threads.isError).toBe(false);
      expect(threads.structuredContent).toMatchObject({
        projectId: boxProject,
        threads: [{ threadId: boxThread, runtimeMode: "auto" }],
      });

      // A full-access agent here is held to the link's `auto` there, which
      // the box's `auto` thread is within.
      const sent = yield* a.call("thread:laptop-full", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Carry on there.",
        clientRequestId: "send-1",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      expect(sent.structuredContent).toMatchObject({ threadId: boxThread, delivery: "started" });
      // The box records which thread here sent it.
      expect((yield* Ref.get(seen)).sends[0]?.linkedSender).toEqual({
        environmentId: laptop.environmentId,
        threadId: "thread:laptop-full",
        title: "thread:laptop-full",
      });

      // A plan-mode agent here may not steer that thread there: the box
      // refuses it, because the call carries the agent's own modes.
      const planned = yield* a.call("thread:laptop-plan", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Change course.",
      });
      expect(failureOf(planned)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      expect((yield* Ref.get(seen)).sends).toHaveLength(1);

      // stop=true stops the thread there as its Stop button does: the whole
      // thread and the tasks it delegated, not just the running turn.
      const stopped = yield* a.call("thread:laptop-full", "t3_thread_interrupt", {
        environmentId: box.environmentId,
        threadId: boxThread,
        stop: true,
        clientRequestId: "stop-1",
      });
      expect(stopped.structuredContent).toMatchObject({
        threadId: boxThread,
        runId: boxRun,
        status: "interrupt_requested",
      });
      expect((yield* Ref.get(seen)).stops).toEqual([
        `thread.stop ${boxThread}`,
        `delegated-tasks.stop ${boxThread}`,
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a policy turning links off stops existing ones from reading threads or probing peers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen = yield* Ref.make<Seen>(nothingSeen);
        const linkSession = yield* Ref.make("");
        const b = yield* serveBox(seen, linkSession);
        const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
        yield* linkTo(Context.get(linking, PeerLinks.PeerLinks), b);
        yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

        const readThread = Effect.gen(function* () {
          const forwarding = yield* PeerForwarding.PeerForwarding;
          return yield* forwarding.readThread(
            {
              environmentId: laptop.environmentId,
              requestNamespace: "client:test",
              thread: undefined,
              client: { sessionId: "test", label: "Test", access: "full-access" },
              capabilities: new Set(["orchestration"]),
              issuedAt: 1,
            },
            box.environmentId,
            { threadId: boxThread },
          );
        }).pipe(
          Effect.provide(
            PeerForwarding.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.mock(ThreadManagement.ThreadManagementService)({}),
                  // Jones forwarding looks projects up; a locked or unlinked read never reaches it.
                  Layer.mock(ProjectService.ProjectService)({}),
                ),
              ),
            ),
          ),
        );
        yield* readThread.pipe(Effect.provideContext(linking));

        const policy = {
          organization: "Example Corp",
          lockedSettings: [],
          limits: { linkedEnvironments: false },
        };
        const locked = yield* Layer.build(
          layerLinkingEnvironment(
            laptop,
            Layer.succeed(
              ServerSecretStore.ServerSecretStore,
              Context.get(linking, ServerSecretStore.ServerSecretStore),
            ),
            Layer.succeed(SqlClient.SqlClient, Context.get(linking, SqlClient.SqlClient)),
            ServerSettings.layerTest({}, policy),
          ),
        );
        yield* Ref.set(b.probes, 0);
        yield* Ref.set(b.bearers, []);
        const read = yield* readThread.pipe(Effect.provideContext(locked), Effect.result);
        const links = yield* Context.get(locked, PeerLinks.PeerLinks).list;
        const message = managedPolicyDeniedMessage(policy.organization, "linked environments");
        expect.soft(read).toMatchObject({ _tag: "Failure", failure: { message } });
        expect
          .soft(links)
          .toMatchObject([
            { environmentId: box.environmentId, status: "unreachable", lastError: message },
          ]);
        expect.soft(yield* Ref.get(b.probes)).toBe(0);
        expect(yield* Ref.get(b.bearers)).toHaveLength(0);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("authenticates the origin of a forwarded wait for an accepted SEND", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const receiver = yield* serveBox(seen, linkSession);
      const sender = yield* makeLaptop;
      yield* linkTo(sender.links, receiver, "auto");
      const { sessionId } = (yield* receiver.linkedSessions)[0]!;
      yield* Ref.set(linkSession, sessionId);

      const caller = "thread:laptop-full";
      const sent = yield* sender.call(caller, "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Continue the task.",
        clientRequestId: "original-send",
        expectedThreadCreatedAt: DateTime.formatIso(liveThreadShell(boxThread).createdAt),
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const { sendProofs } = yield* Ref.get(seen);
      expect(sendProofs).toHaveLength(1);
      const proof = sendProofs[0]!;
      const wait = (remoteTaskSend: RemoteTaskSendProof) =>
        sender.call(caller, "t3_thread_wait", {
          environmentId: box.environmentId,
          threadId: boxThread,
          runId: boxRun,
          childProgressForRunId: boxRun,
          untilDelegatedWorkSettled: true,
          remoteTaskSend,
        });
      const waited = yield* wait(proof);
      expect(waited.isError, JSON.stringify(waited.content)).toBe(false);
      expect((yield* Ref.get(seen)).waits.at(-1)?.delegatedResultForSend).toEqual({
        messageId: (sent.structuredContent as { messageId: string }).messageId,
        origin: { sessionId, environmentId: laptop.environmentId, threadId: caller },
      });
      const wrongDigest = proof.requestDigest === "0".repeat(64) ? "f" : "0";
      const refused = yield* wait({ ...proof, requestDigest: wrongDigest.repeat(64) });
      expect(failureOf(refused)).toMatchObject({ code: "request_conflict" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a forwarded wait short and its retries scoped to the caller", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

      const overCap = yield* a.call("thread:laptop-full", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 600_000,
      });
      expect(failureOf(overCap)).toMatchObject({ code: "invalid_request" });
      expect(failureOf(overCap)?.message).toContain("45000");
      expect((yield* Ref.get(seen)).waits).toEqual([]);

      const waited = yield* a.call("thread:laptop-full", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 45_000,
      });
      expect(waited.structuredContent).toEqual({
        threadId: boxThread,
        runId: boxRun,
        status: "completed",
        timedOut: false,
      });
      expect((yield* Ref.get(seen)).waits.map(({ timeoutMs }) => timeoutMs)).toEqual([45_000]);

      const send = (caller: string, clientRequestId: string) =>
        a.call(caller, "t3_thread_send", {
          environmentId: box.environmentId,
          threadId: boxThread,
          message: "Once.",
          clientRequestId,
        });
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-other", "same-key");
      const [first, retried, other] = (yield* Ref.get(seen)).sends.map((input) => input.commandId);
      // The box sees every caller here as the one link, so the key is scoped
      // to its caller before it leaves: a retry matches, another agent's same
      // key does not.
      expect(retried).toBe(first);
      expect(other).not.toBe(first);
      expect(first).not.toContain("same-key");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("looks up an ordinary linked SEND by the original caller key without sending again", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const session = yield* Ref.make("");
      const receiver = yield* serveBox(seen, session);
      const sender = yield* makeLaptop;
      yield* linkTo(sender.links, receiver, "auto");
      yield* Ref.set(session, (yield* receiver.linkedSessions)[0]!.sessionId);
      const caller = "thread:laptop-full";
      const request = {
        environmentId: box.environmentId,
        threadId: boxThread,
        clientRequestId: "lost-response",
      };
      const lookup = (who: string, input = request) =>
        sender.call(who, "t3_thread_send_receipt", input);
      const original = yield* sender.call(caller, "t3_thread_send", {
        ...request,
        message: "Synthetic message",
      });
      expect(original.isError).toBe(false);
      const before = yield* Ref.get(seen);
      expect(before.sends).toHaveLength(1);
      const recovered = yield* lookup(caller);
      const result = original.structuredContent;
      if (!result || typeof result !== "object" || !("messageId" in result))
        return yield* Effect.die("Expected a send receipt");
      expect(recovered.structuredContent).toEqual({
        outcome: "accepted",
        sent: {
          messageId: result.messageId,
          runId: boxRun,
          status: "running",
          delivery: "started",
        },
      });
      const unknown = { outcome: "unknown", sent: null };
      expect((yield* lookup("thread:laptop-other")).structuredContent).toEqual(unknown);
      expect(
        (yield* lookup(caller, { ...request, threadId: usersThread })).structuredContent,
      ).toEqual(unknown);
      expect(
        (yield* lookup(caller, { ...request, clientRequestId: "absent" })).structuredContent,
      ).toEqual(unknown);
      expect(yield* Ref.get(seen)).toEqual(before);
      const conflict = yield* sender.call(caller, "t3_thread_send", {
        ...request,
        message: "Different message",
      });
      expect(failureOf(conflict)?.code).toBe("request_conflict");
      expect((yield* Ref.get(seen)).sends).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("launches in a linked environment with the caller's modes, retry-safe", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
      const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
      const launch = (caller: string, args: Record<string, unknown> = {}) =>
        a.call(caller, "t3_thread_launch", {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Run the suite there",
          modelSelection: codex,
          message: "Run the suite.",
          clientRequestId: "launch-1",
          ...args,
        });

      const first = yield* launch("thread:laptop-plan");
      expect(first.isError).toBe(false);
      expect(first.structuredContent).toMatchObject({
        projectId: boxProject,
        modelSelection: codex,
      });
      const retried = yield* launch("thread:laptop-plan");
      const [launched, relaunched] = (yield* Ref.get(seen)).launches;
      // The thread there runs with the caller's own modes here, below the
      // link's full access, and a retry asks for the same thread.
      expect(launched).toMatchObject({ runtimeMode: "full-access", interactionMode: "plan" });
      expect(relaunched?.threadId).toBe(launched?.threadId);
      expect(retried.structuredContent).toEqual(first.structuredContent);

      // An escalation past the caller's own modes is refused here.
      const escalated = yield* launch("thread:laptop-plan", { interactionMode: "default" });
      expect(failureOf(escalated)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      // A pending upload lives here, so it cannot go along.
      yield* Ref.set(b.bearers, []);
      const withUpload = yield* launch("thread:laptop-full", {
        clientRequestId: "launch-2",
        attachments: [
          { type: "image", id: "upload-1", name: "a.png", mimeType: "image/png", sizeBytes: 1 },
        ],
      });
      expect(failureOf(withUpload)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect((yield* Ref.get(seen)).launches).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("brings a repository to a linked environment, only through full access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const b = yield* serveBox(seen, yield* Ref.make(""));
      const a = yield* makeLaptop;
      const clone = { repository: "pingdotgg/t3code", destinationPath: "/home/box/t3code" };
      const register = { title: "t3code", workspaceRoot: "/home/box/t3code" };

      yield* linkTo(a.links, b, "full-access");
      const cloned = yield* a.call("thread:laptop-full", "t3_project_clone", {
        environmentId: box.environmentId,
        ...clone,
      });
      expect(cloned.structuredContent).toMatchObject({ cwd: clone.destinationPath });
      const created = yield* a.call("thread:laptop-full", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(created.structuredContent).toMatchObject(register);
      expect((yield* Ref.get(seen)).clones).toEqual([clone]);
      expect((yield* Ref.get(seen)).projects).toMatchObject([register]);

      // A plan-mode agent here may not, and nothing leaves.
      yield* Ref.set(b.bearers, []);
      const planned = yield* a.call("thread:laptop-plan", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(failureOf(planned)).toMatchObject({ code: "capability_denied" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Nor may a full-access agent through a link with less: the box holds it.
      yield* linkTo(a.links, b, "auto");
      for (const [name, args] of [
        ["t3_project_clone", clone],
        ["t3_project_create", register],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, {
          environmentId: box.environmentId,
          ...args,
        });
        const failure = failureOf(refused);
        expect(failure, name).toMatchObject({ code: "capability_denied" });
        // The agent's thread is full access; what holds it is the link's access.
        expect(failure.message, name).toContain("linked environment");
        expect(failure.message, name).not.toContain("calling thread");
      }
      expect((yield* Ref.get(seen)).clones).toHaveLength(1);
      expect((yield* Ref.get(seen)).projects).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("runs any tool that takes a linked environment there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

      const there = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(there.structuredContent).toMatchObject({ threadId: boxThread, runtimeMode: "auto" });
      const archived = yield* a.call("thread:laptop-full", "t3_thread_organize", {
        environmentId: box.environmentId,
        threadId: boxThread,
        action: "archive",
      });
      expect(archived.isError).toBe(false);
      expect((yield* Ref.get(seen)).stops).toEqual([`thread.archive ${boxThread}`]);
      // A cursorless read from here gets the newest page there, as it does locally.
      const read = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(read.isError).toBe(false);
      const clientRead = yield* a.callAsClient("t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(clientRead.isError).toBe(false);
      expect((yield* Ref.get(seen)).reads).toEqual([
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
      ]);
      // An item read names its own page, and `historySource` stays on this side of the link.
      const itemRead = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
        itemId: "item-synthetic",
        historySource: "live",
      });
      expect(itemRead.isError).toBe(false);
      // No forwarded newest-page cursor: the box applies its own unbounded item lookup.
      expect((yield* Ref.get(seen)).reads.slice(2)).toEqual([
        { beforePosition: Infinity, itemId: "item-synthetic", limit: 10, view: "messages" },
      ]);

      // This environment's own id keeps the call here.
      const own = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: laptop.environmentId,
      });
      expect(own.structuredContent).toMatchObject({
        threadId: "thread:laptop-full",
        runtimeMode: "full-access",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reads an existing thread through a read-only link without permitting a message", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const b = yield* serveBox(seen, yield* Ref.make(""));
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "read-only");
      const target = { environmentId: box.environmentId, threadId: usersThread };

      const read = yield* a.call("thread:laptop-full", "t3_thread_read", target);
      expect(read.isError).toBe(false);
      expect(read.structuredContent).toMatchObject({ thread: { threadId: usersThread } });

      const send = yield* a.call("thread:laptop-full", "t3_thread_send", {
        ...target,
        message: "This must not be delivered.",
      });
      expect(failureOf(send)).toMatchObject({ code: "capability_denied" });
      expect((yield* Ref.get(seen)).sends).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses what a linked environment cannot take before anything leaves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
      yield* Ref.set(b.bearers, []);

      const unknown = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: EnvironmentId.make("environment-elsewhere"),
        threadId: boxThread,
      });
      expect(failureOf(unknown)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // The box sees only the link's credential, so one that may not control
      // threads here may not reach them there either.
      const previewOnly = new Set<McpInvocationContext.McpCapability>(["preview"]);
      for (const [name, args] of [
        ["t3_environment_links", {}],
        ["t3_project_list", { environmentId: box.environmentId }],
        ["t3_thread_list", { environmentId: box.environmentId, projectId: boxProject }],
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        ["t3_thread_wait", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "Carry on there." },
        ],
        [
          "t3_thread_organize",
          { environmentId: box.environmentId, threadId: boxThread, action: "archive" },
        ],
        [
          "t3_thread_launch",
          {
            environmentId: box.environmentId,
            projectId: boxProject,
            title: "Start there",
            modelSelection: { instanceId: "codex", model: "gpt-5" },
            message: "Start there.",
          },
        ],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, args, previewOnly);
        expect(failureOf(refused), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Work a desk's link started here never uses this laptop's links: the
      // box would see the laptop, not the desk, so its fence could not hold.
      for (const [name, args] of [
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "From the desk." },
        ],
        [
          "t3_thread_launch",
          { environmentId: box.environmentId, projectId: boxProject, title: "x" },
        ],
      ] as const) {
        const relayed = yield* a.call("thread:laptop-from-desk", name, args);
        expect(failureOf(relayed), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "refuses sends before mutation on an old receiver while reads and Stop remain available",
  () => {
    let supportsPolicy = false;
    const calls: Array<Parameters<PeerMcpClient.PeerMcpClient["Service"]["call"]>[0]> = [];
    const scope: McpInvocationContext.McpInvocationScope = {
      environmentId: laptop.environmentId,
      requestNamespace: "source-session",
      issuedAt: 1,
      capabilities: new Set(["orchestration"]),
      client: undefined,
      thread: {
        threadId: ThreadId.make("thread:source"),
        providerSessionId: "source-session",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
    };
    return Effect.gen(function* () {
      const forwarding = yield* PeerForwarding.PeerForwarding;
      const send = () =>
        forwarding.call(scope, OrchestratorToolkit.tools.t3_thread_send, box.environmentId, {
          threadId: boxThread,
          message: "Carry on.",
          clientRequestId: "same-operation",
        });
      const refused = yield* send().pipe(Effect.flip);
      expect(refused.code).toBe("capability_denied");
      expect(calls.map((call) => call.tool)).toEqual(["t3_thread_read"]);
      yield* forwarding.readThread(scope, box.environmentId, { threadId: boxThread });
      yield* forwarding.interruptThread(scope, box.environmentId, {
        threadId: boxThread,
        stop: true,
      });
      expect(calls.map((call) => call.tool)).toEqual([
        "t3_thread_read",
        "t3_thread_read",
        "t3_thread_interrupt",
      ]);
      supportsPolicy = true;
      yield* send();
      yield* send();
      const sent = calls.filter((call) => call.tool === "t3_thread_send");
      expect(sent).toHaveLength(2);
      expect(sent[0]?.arguments.clientRequestId).toBe(sent[1]?.arguments.clientRequestId);
      expect(sent[0]?.origin).toEqual(sent[1]?.origin);
      expect(sent[0]?.origin).toMatchObject({
        environmentId: laptop.environmentId,
        thread: { threadId: "thread:source" },
      });
      const expectedOrigin = {
        schemaVersion: "t3.linked-message-origin/v1",
        environmentId: laptop.environmentId,
        thread: { threadId: "thread:source", title: "thread:source" },
      };
      expect(sent[0]?.origin).toEqual(expectedOrigin);
      expect(sent[0]?.context).toMatchObject({
        thread: { threadId: "thread:source", title: "thread:source" },
        project: { projectId: "project:mcp-test", title: "Source project" },
      });
      yield* forwarding.call(scope, ProjectToolkit.tools.t3_thread_launch, box.environmentId, {
        title: "Remote task",
        message: "Do the work.",
      });
      yield* forwarding.call(scope, OrchestratorToolkit.tools.t3_thread_link, box.environmentId, {
        action: "accept",
        from: { environmentId: laptop.environmentId, threadId: ThreadId.make("thread:source") },
      });
      yield* forwarding.call(scope, OrchestratorToolkit.tools.schedule_task, box.environmentId, {
        prompt: "Check the work.",
        schedule: { type: "interval", everyMs: 3_600_000 },
      });
      yield* forwarding.waitForThread(scope, box.environmentId, { threadId: boxThread });
      const mutations = calls.filter((call) =>
        ["t3_thread_send", "t3_thread_launch", "t3_thread_link", "schedule_task"].includes(
          call.tool,
        ),
      );
      expect(mutations).toHaveLength(5);
      for (const call of mutations) {
        expect(call.context).toMatchObject({
          thread: { threadId: "thread:source", title: "thread:source" },
          project: { projectId: "project:mcp-test", title: "Source project" },
        });
        expect(call.origin).toEqual(call.tool === "schedule_task" ? undefined : expectedOrigin);
      }
      expect(
        calls
          .filter((call) =>
            ["t3_thread_read", "t3_thread_interrupt", "t3_thread_wait"].includes(call.tool),
          )
          .every((call) => call.context === undefined),
      ).toBe(true);
      yield* forwarding.call(scope, OrchestratorToolkit.tools.t3_thread_goal, box.environmentId, {
        threadId: boxThread,
        action: "pause",
      });
      expect(calls.at(-1)?.context).toBeUndefined();
      yield* forwarding.call(
        scope,
        OrchestratorToolkit.tools.schedule_task.annotate(Tool.Readonly, true),
        box.environmentId,
        { prompt: "Read only.", schedule: { type: "interval", everyMs: 3_600_000 } },
      );
      expect(calls.at(-1)?.context).toBeUndefined();
      expect(
        calls
          .filter((call) => call.tool === "t3_thread_read")
          .every((call) => call.origin === undefined),
      ).toBe(true);
    }).pipe(
      Effect.provide(
        PeerForwarding.layer.pipe(
          Layer.provide(NodeCrypto.layer),
          Layer.provide(Sqlite.layerMemory),
          Layer.provide(
            Layer.mock(PeerLinks.PeerLinks)({
              disabled: undefined,
              enabled: Effect.succeed(true),
              currentGeneration: () => Effect.succeedSome("original-link"),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              getById: (id) => Effect.succeedSome({ id, title: "Source project" } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
              getThreadRecords: (id) => Effect.succeed(idleThreadProjection(liveThreadShell(id))),
            }),
          ),
          Layer.provide(
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (input) =>
                Effect.sync(() => {
                  calls.push(input);
                  return (
                    input.tool === "orchestrator_capabilities"
                      ? legacyCapabilities
                      : input.tool === "t3_thread_wait"
                        ? { timedOut: false }
                        : input.tool === "t3_thread_read" && supportsPolicy
                          ? {
                              remoteMessagePolicy: {
                                schemaVersion: "t3.linked-message-policy/v1",
                                authenticatedOrigin: true,
                                incomingAcceptance: true,
                              },
                            }
                          : {}
                  ) as never;
                }),
            }),
          ),
        ),
      ),
    );
  },
);

it.effect("keeps an older peer's linked task wait independent of unrelated work", () => {
  const version = "t3.remote-task-named-settlement/v1";
  const sendVersion = "jones.remote-task-send-settlement/v1";
  let advertised: string | undefined;
  let advertisedSend: string | undefined;
  const requests: Array<Parameters<PeerMcpClient.PeerMcpClient["Service"]["call"]>[0]> = [];
  const scope: McpInvocationContext.McpInvocationScope = {
    environmentId: laptop.environmentId,
    requestNamespace: "source-session",
    issuedAt: 1,
    capabilities: new Set(["orchestration"]),
    client: undefined,
    thread: {
      threadId: ThreadId.make("thread:source"),
      providerSessionId: "source-session",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
  };
  const continuation = RunId.make("run:box-continued");
  return Effect.gen(function* () {
    const forwarding = yield* PeerForwarding.PeerForwarding;
    for (advertised of [undefined, "t3.remote-task-named-settlement/v2", version]) {
      const waited = yield* forwarding.waitForThread(
        scope,
        box.environmentId,
        {
          threadId: boxThread,
          runId: boxRun,
          childProgressForRunId: boxRun,
          untilDelegatedWorkSettled: true,
          observeBlockingQuestions: true,
        },
        { namedSettlementOnly: true },
      );
      expect(waited).toMatchObject({ runId: continuation, status: "completed", timedOut: false });
      expect(requests.at(-2)?.tool).toBe("orchestrator_capabilities");
      expect(requests.at(-1)?.arguments).toMatchObject({
        threadId: boxThread,
        runId: boxRun,
        observeBlockingQuestions: true,
      });
      expect(requests.at(-1)?.arguments.untilDelegatedWorkSettled).toBe(
        advertised === version ? true : undefined,
      );
    }
    advertised = version;
    const remoteTaskSend = {
      clientRequestId: "restart-send",
      requestDigest: "d".repeat(64),
      threadCreatedAt: "2026-01-01T12:00:00.000Z",
    };
    const waitForRestart = () =>
      forwarding.waitForThread(
        scope,
        box.environmentId,
        {
          threadId: boxThread,
          runId: boxRun,
          childProgressForRunId: boxRun,
          untilDelegatedWorkSettled: true,
          remoteTaskSend,
        },
        { namedSettlementOnly: true, expectedGeneration: "peer-generation" },
      );
    const previousRequests = requests.length;
    const refused = yield* waitForRestart().pipe(Effect.flip);
    expect(refused.code).toBe("orchestration_error");
    expect(requests.slice(previousRequests).map(({ tool }) => tool)).toEqual([
      "orchestrator_capabilities",
    ]);
    advertisedSend = sendVersion;
    yield* waitForRestart();
    expect(requests.at(-1)).toMatchObject({
      tool: "t3_thread_wait",
      expectedGeneration: "peer-generation",
      arguments: { runId: boxRun, untilDelegatedWorkSettled: true, remoteTaskSend },
    });
  }).pipe(
    Effect.provide(
      PeerForwarding.layer.pipe(
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(PeerLinks.PeerLinks)({
            disabled: "Linked environments is turned off by policy.",
            enabled: Effect.succeed(false),
          }),
        ),
        Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          }),
        ),
        Layer.provide(
          Layer.mock(PeerMcpClient.PeerMcpClient)({
            call: (input) =>
              Effect.sync(() => {
                requests.push(input);
                if (input.tool === "orchestrator_capabilities")
                  return {
                    ...legacyCapabilities,
                    features: {
                      ...legacyCapabilities.features,
                      remoteTaskNamedSettlementVersion: advertised,
                      remoteTaskSendSettlementVersion: advertisedSend,
                    },
                  } as never;
                return {
                  threadId: boxThread,
                  runId: continuation,
                  status: "completed",
                  // The legacy receiver waits for a newer run that is still blocked on approval.
                  timedOut:
                    advertised !== version && input.arguments.untilDelegatedWorkSettled === true,
                } as never;
              }),
          }),
        ),
      ),
    ),
  );
});

it.effect("refuses a launch there above the link's access, naming the link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

      // A full-access agent here asks for more than the link allows there.
      const launchAboveLink = a.call("thread:laptop-full", "t3_thread_launch", {
        environmentId: box.environmentId,
        projectId: boxProject,
        title: "Run the suite there",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        message: "Run the suite.",
        runtimeMode: "full-access",
      });
      const { message } = failureOf(yield* launchAboveLink);
      expect(message).toContain('"Box"');
      expect(message).toContain("auto");
      expect(message).toContain("full-access");
      expect(message).not.toContain("parent mode");
      expect((yield* Ref.get(seen)).launches).toEqual([]);

      // Once the link has expired, that is what the agent needs to hear.
      yield* TestClock.adjust(Duration.days(31));
      expect(failureOf(yield* launchAboveLink).message).toContain("expired");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const refusedRead = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const beforePositionRefusal = refusedRead(
  `Invalid parameters for tool 't3_thread_read': Unknown argument "beforePosition". Accepted arguments: limit, view.`,
);

it("recognizes only a validation refusal of beforePosition", () => {
  const cases: Array<[OrchestratorMcpFailure, boolean]> = [
    [beforePositionRefusal, true],
    [
      refusedRead(
        `Invalid parameters for tool 't3_thread_read': Unknown arguments "runLimit", "beforePosition". Accepted arguments: limit.`,
      ),
      true,
    ],
    [refusedRead(`Invalid parameters for tool 't3_thread_read': Unknown argument "limit".`), false],
    // A thread id can carry the same words; only the refusal's code and prefix count.
    [
      new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: `Thread Unknown argument "beforePosition". Accepted arguments: x. is no longer available.`,
      }),
      false,
    ],
  ];
  for (const [failure, expected] of cases) {
    expect(PeerForwarding.refusesBeforePosition(failure)).toBe(expected);
  }
});

it.effect("retries a newest-page read without its cursor when the peer refuses the cursor", () =>
  Effect.gen(function* () {
    const sent: Array<unknown> = [];
    const olderPeer = (args: unknown): Effect.Effect<string, OrchestratorMcpFailure> => {
      sent.push(args);
      return "beforePosition" in (args as object)
        ? Effect.fail(beforePositionRefusal)
        : Effect.succeed("forward page");
    };
    const params = { threadId: "thread:box-auto", limit: 35 };
    const newest = { ...params, beforePosition: Number.MAX_SAFE_INTEGER };

    const page = yield* PeerForwarding.readNewestOrRetry(olderPeer, newest, params);

    expect(page).toBe("forward page");
    expect(sent).toEqual([newest, params]);
  }),
);
