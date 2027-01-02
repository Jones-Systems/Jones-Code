/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeOS from "node:os";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { PreviewTabId } from "@t3tools/contracts/preview";
import {
  PREVIEW_AUTOMATION_SERVER_OPERATIONS,
  type PreviewAutomationRequest,
} from "@t3tools/contracts/previewAutomation";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import { createPendingAttachmentId } from "../../attachmentStore.ts";
import * as Config from "../../config.ts";
import * as Access from "../../mcp/McpToolAccess.ts";
import * as Http from "../../mcp/McpHttpServer.ts";
import * as Invocation from "../../mcp/McpInvocationContext.ts";
import * as Mcp from "../../mcp/OrchestratorMcpService.ts";
import * as PreviewAutomationBroker from "../../mcp/PreviewAutomationBroker.ts";
import * as PreviewHandlers from "../../mcp/toolkits/preview/handlers.ts";
import { PreviewStandardToolkit } from "../../mcp/toolkits/preview/tools.ts";
import * as PreviewControlsHandlers from "../../mcp/toolkits/previewControls/handlers.ts";
import { PreviewControlsToolkit } from "../../mcp/toolkits/previewControls/tools.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { ClaudeProviderCapabilities } from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Sink from "../../orchestration-v2/EventSink.ts";
import * as Legacy from "../../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as Registry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Launch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import * as Harness from "../../../testkit/ProviderReplayHarness.ts";
import * as Database from "../../persistence/Sqlite.ts";
import * as PeerLinkRequests from "../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as Remote from "../../peer/RemoteDelegation.ts";
import * as HandoffTestkit from "./handoffUnused.testkit.ts";
import * as GuardStore from "../destructiveGuardHold/store.ts";
import * as Preview from "../../preview/Manager.ts";
import { saveDownloadToThread } from "../previewDownloads/saveDownload.ts";
import * as Projects from "../../project/ProjectService.ts";
import * as Providers from "../../provider/ProviderRegistry.ts";
import * as Scheduled from "../../scheduledTasks/ScheduledTaskService.ts";
import * as Secrets from "../../secrets/SecretRequests.ts";
import * as Settings from "../../serverSettings.ts";
import * as Git from "../../vcs/GitVcsDriver.ts";
import * as Conversation from "../conversationWorkspace/ConversationPolicy.ts";
import * as ContinuityRuntime from "../goals/continuity/RuntimeIntegration.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as Personal from "../workstreams/personal/service.ts";
import * as SettlementOrigins from "../settlementOrigins/SettlementOrigins.ts";
import * as SettlementRestore from "../settlementRestore/SettlementRestore.ts";
import * as GitManager from "../../git/GitManager.ts";
import * as HtmlRender from "../../htmlRender/HtmlRender.ts";
import * as Issues from "../../issue/IssueService.ts";
import * as HtmlHandlers from "../../mcp/toolkits/html/handlers.ts";
import { HtmlRenderToolkit } from "../../mcp/toolkits/html/tools.ts";
import * as IssuesHandlers from "../../mcp/toolkits/issues/handlers.ts";
import { IssuesToolkit } from "../../mcp/toolkits/issues/tools.ts";
import * as PullRequestsHandlers from "../../mcp/toolkits/pullRequests/handlers.ts";
import { PullRequestsToolkit } from "../../mcp/toolkits/pullRequests/tools.ts";
import * as PullRequestSync from "../../orchestration-v2/PullRequestSyncReactor.ts";
import * as ThreadIssues from "../../orchestration-v2/ThreadIssueService.ts";
import * as ReviewGuides from "../../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequests from "../../pullRequest/PullRequestService.ts";
import * as PullRequestWatches from "../../pullRequest/PullRequestWatchService.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import * as UserResponse from "./userResponseRequest/UserResponseRequestMcpService.ts";
import { handlers as userResponseHandlers } from "./userResponseRequest/handlers.ts";
import { UserResponseRequestToolkit } from "./userResponseRequest/tools.ts";
import { SettlementRestoreHandlersLive } from "./settlementRestore/handlers.ts";
import { SettlementRestoreToolkit } from "./settlementRestore/tools.ts";
import { fixture } from "../taskContinuation/testkit.ts";

const instanceId = ProviderInstanceId.make("codex");
const f = fixture();
const scope = f.scope;
const probe = {
  success: Schema.Boolean,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [Invocation.McpInvocationContext, Threads.ThreadManagementService],
};
const hidden = McpSchema.EnabledWhen;
const tools = Toolkit.make(
  Tool.make("read", probe),
  Tool.make("act", probe).annotate(hidden, Invocation.hiddenFromOutsideClients),
  Tool.make("write", probe),
  Tool.make("capability", probe),
  Tool.make("thread", probe),
  Tool.make("start", probe),
  Tool.make("continue", probe),
  Tool.make("environment", probe),
  Tool.make("operation", { ...probe, parameters: Schema.Struct({ read: Schema.Boolean }) }),
);
const answer = () => Effect.succeed(true);
const probes = Access.toLayer(tools, {
  read: Access.reads(answer),
  act: Access.actsAsCaller(answer),
  write: Access.writes(answer),
  capability: Access.writesWithCapability(answer),
  thread: Access.writesThreads(() => [], answer),
  start: Access.startsThreads(() => ({}), answer, "stamped"),
  continue: Access.startsOrContinuesThreads(() => ({}), answer, "stamped"),
  environment: Access.writesEnvironment(answer),
  operation: Access.readsOrWritesThreads(
    (input) => input.read,
    () => [],
    answer,
  ),
});
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "composition", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "composition", version: "1" },
  },
  getClient: Effect.die("The probe never calls back to a client."),
});
const decodeThreadId = Schema.decodeUnknownEffect(ThreadId);
const decodeToolResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Union([Schema.Boolean, Schema.Struct({ code: Schema.String })])),
);
const call = (name: string, args: Record<string, unknown> = {}) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.flatMap(({ content }) =>
      decodeToolResult(content.map((part) => (part.type === "text" ? part.text : "")).join("")),
    ),
    Effect.provideService(Invocation.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, client),
  );

const callText = (
  name: string,
  callerScope: Invocation.McpInvocationScope,
  args: Record<string, unknown>,
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((mcp) => mcp.callTool({ name, arguments: args })),
    Effect.map(({ content }) =>
      content.map((part) => (part.type === "text" ? part.text : "")).join(""),
    ),
    Effect.provideService(Invocation.McpInvocationContext, callerScope),
    Effect.provideService(McpSchema.McpServerClient, client),
  );

const callJson = (...call: Parameters<typeof callText>) =>
  callText(...call).pipe(
    Effect.map((text) => {
      assert.match(text, /^\s*\{/, `${call[0]} returned ${text}`);
      return JSON.parse(text) as Record<string, unknown>;
    }),
  );

type Services =
  | Mcp.OrchestratorMcpService
  | Orchestrator.OrchestratorV2
  | Threads.ThreadManagementService
  | ProjectionStore.ProjectionStoreV2
  | Personal.PersonalWorkstreams
  | Conversation.ConversationPolicy
  | Sink.EventSinkV2
  | SqlClient.SqlClient
  | Settings.ServerSettingsService
  | Config.ServerConfig
  | Receipts.CommandReceiptStoreV2
  | Providers.ProviderRegistry
  | Registry.ProviderAdapterRegistryV2
  | Launch.ThreadLaunchService
  | Git.GitVcsDriver
  | Projects.ProjectService
  | Scheduled.ScheduledTaskService
  | Secrets.SecretRequests
  | Remote.RemoteDelegation
  | ServerEnvironment.ServerEnvironment
  | ServerEnvironment.ServerEnvironmentIdentity
  | Layer.Success<typeof NodeCrypto.layer>;

// Real receipts, admission, projections and policy share a database. Only provider discovery and
// unrelated, uncalled boundaries are substituted; opening a provider process is an error.
const scenario = <E>(
  body: (context: {
    cwd: string;
    catalog: Ref.Ref<ReadonlyArray<ServerProvider>>;
  }) => Effect.Effect<void, E, Services>,
  options?: {
    /** Also given to the orchestrator, which checks an existing worktree again. */
    readonly git?: Layer.Layer<Git.GitVcsDriver>;
    readonly isMcpCallerAttached?: Parameters<typeof Harness.layerWithRegistry>[2] extends infer O
      ? O extends { readonly isMcpCallerAttached?: infer F }
        ? F
        : never
      : never;
  },
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("mcp-delegation-composition");
      const baseConfig = yield* Harness.makeReplayServerConfig("mcp-delegation-composition");
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cacheRoot = path.join(NodeOS.homedir(), "Library", "Caches");
      yield* fs.makeDirectory(cacheRoot, { recursive: true });
      const conversationState = yield* fs.makeTempDirectoryScoped({
        directory: cacheRoot,
        prefix: "jones-mcp-conversation-",
      });
      const stateDir = yield* fs.realPath(conversationState);
      // The environment ID is linked from a temporary file in stateDir, so it lives beside it.
      const config = {
        ...baseConfig,
        stateDir,
        environmentIdPath: path.join(stateDir, "environment-id"),
      };
      const registry = Registry.layerFromAdapters([
        {
          instanceId,
          driver: ProviderDriverKind.make("codex"),
          getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: () => Effect.die("Admission tests never open a provider process."),
        },
        {
          instanceId: f.provider.providerInstanceId,
          driver: f.provider.driver,
          getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: () => Effect.die("Status tests never open a provider process."),
        },
      ]);
      const catalog = yield* Ref.make<ReadonlyArray<ServerProvider>>([
        {
          instanceId,
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "test",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-10-25T20:00:00.000Z",
          slashCommands: [],
          skills: [],
          models: [
            {
              slug: f.parent.thread.modelSelection.model,
              name: "Fixture",
              isCustom: true,
              capabilities: null,
            },
          ],
        },
      ]);
      const database = Database.layerMemory;
      const settings = Settings.layerTest();
      const configLayer = Layer.succeed(Config.ServerConfig, config);
      const receiptsLayer = Receipts.layer.pipe(Layer.provide(database));
      const projectionsLayer = ProjectionStore.layer.pipe(Layer.provide(database));
      const environmentIdentityLayer = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(scope.environmentId),
      });
      const environmentLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(scope.environmentId),
      });
      const runtime = Harness.layerWithRegistry(
        { name: "mcp-delegation-composition", runtimePolicyOverride: { cwd } },
        registry,
        {
          databaseLayer: database,
          serverConfigLayer: configLayer,
          runEffectWorker: false,
          ...(options?.isMcpCallerAttached === undefined
            ? {}
            : { isMcpCallerAttached: options.isMcpCallerAttached }),
        },
      ).pipe(options?.git === undefined ? Function.identity : Layer.provide(options.git));
      const threads = Threads.layer.pipe(
        Layer.provideMerge(runtime),
        Layer.provide(settings),
        Layer.provide(receiptsLayer),
        Layer.provide(Legacy.layer.pipe(Layer.provide(runtime), Layer.provide(database))),
      );
      const policy = Conversation.layer.pipe(Layer.provide(database), Layer.provide(configLayer));
      const personal = Personal.layer.pipe(
        Layer.provide(database),
        Layer.provide(configLayer),
        Layer.provide(environmentIdentityLayer),
      );
      const dependencies = Layer.mergeAll(
        threads,
        database,
        projectionsLayer,
        settings,
        configLayer,
        receiptsLayer,
        environmentIdentityLayer,
        environmentLayer,
        policy,
        registry,
        personal,
        Layer.mock(Providers.ProviderRegistry)({
          getProviders: Ref.get(catalog),
          refreshInstance: () => Ref.get(catalog),
          refreshWorkspaceSnapshot: () => Ref.get(catalog),
        }),
        Layer.mock(Launch.ThreadLaunchService)({
          checkWorktreeBase: () => Effect.void,
          childWorktreeRepositories: () => Effect.undefined,
          prepareRun: () => Effect.void,
        }),
        options?.git ?? Layer.mock(Git.GitVcsDriver)({}),
        Layer.mock(Projects.ProjectService)({
          workspaceScanDirectory: (path) => Effect.succeed(path),
          getById: (id) =>
            Effect.succeedSome({
              id,
              title: "Delegation fixture",
              workspaceRoot: cwd,
              repositoryIdentity: null,
              faviconPath: null,
              defaultModelSelection: f.parent.thread.modelSelection,
              defaultThreadEnvMode: null,
              scripts: [],
              createdAt: "2026-11-12T00:00:00Z",
              updatedAt: "2026-11-12T00:00:00Z",
              deletedAt: null,
            }),
        }),
        Layer.mock(Scheduled.ScheduledTaskService)({}),
        Layer.mock(Secrets.SecretRequests)({}),
        Layer.mock(Remote.RemoteDelegation)({}),
      ).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)));
      const layer = Layer.mergeAll(dependencies, Mcp.layer.pipe(Layer.provide(dependencies)));
      yield* body({ cwd, catalog }).pipe(Effect.provide(layer));
    }),
  ).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

const startParent = (cwd: string | null) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("composition:parent"),
      createdBy: "user",
      creationSource: "web",
      threadId: scope.thread!.threadId,
      projectId: f.parent.thread.projectId,
      title: "Parent",
      modelSelection: f.parent.thread.modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("composition:start"),
      createdBy: "user",
      creationSource: "web",
      threadId: scope.thread!.threadId,
      messageId: MessageId.make("composition:message"),
      text: "Delegate the work.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
  });

it.effect(
  "refuses unsolicited supervision before admission, but replays an accepted child without a current catalog",
  () =>
    scenario(({ cwd, catalog }) =>
      Effect.gen(function* () {
        yield* startParent(cwd);
        const service = yield* Mcp.OrchestratorMcpService;
        const threads = yield* Threads.ThreadManagementService;
        const request = {
          task: "Read the source.",
          runtimeMode: "approval-required" as const,
          mode: "async" as const,
          clientRequestId: "composition:delegate",
        };
        const refused = yield* service.delegateTask(scope, request).pipe(Effect.flip);
        assert.equal(refused.code, "invalid_request");
        assert.include(refused.message, "supervisionRequestedByUser");
        assert.isEmpty((yield* threads.getThreadProjection(scope.thread!.threadId)).subagents);
        const first = yield* service.delegateTask(scope, {
          ...request,
          supervisionRequestedByUser: true,
        });
        assert.isNotNull(first.childThreadId);
        const child = yield* threads.getThreadProjection(first.childThreadId!);
        assert.equal(child.thread.runtimeMode, "approval-required");
        assert.equal(child.thread.lineage.parentThreadId, scope.thread!.threadId);
        assert.equal(child.thread.forkedFrom?.type, "node");
        yield* Ref.set(catalog, []);
        const replay = yield* service.delegateTask(scope, request);
        assert.equal(replay.taskId, first.taskId);
        assert.equal(replay.childThreadId, first.childThreadId);
        assert.equal(replay.model, first.model);
        assert.lengthOf((yield* threads.getThreadProjection(scope.thread!.threadId)).subagents, 1);
        const fresh = yield* service
          .delegateTask(scope, { task: "New work.", clientRequestId: "composition:fresh" })
          .pipe(Effect.flip);
        assert.equal(fresh.code, "provider_unavailable");
      }),
    ),
);

it.effect(
  "registered MCP write wrappers consult the real conversation policy while reads remain available",
  () =>
    scenario(({ cwd }) =>
      Effect.gen(function* () {
        yield* startParent(cwd);
        const policy = yield* Conversation.ConversationPolicy;
        yield* policy.allocate({
          threadId: scope.thread!.threadId,
          projectId: f.parent.thread.projectId,
          projectRoot: cwd,
        });
        const server = Http.toolkitRegistration(tools, probes).pipe(
          Layer.provideMerge(Http.layerInProcessMcpServer),
        );
        yield* Effect.gen(function* () {
          assert.equal(yield* call("read"), true);
          assert.equal(yield* call("operation", { read: true }), true);
          assert.deepEqual(yield* call("operation", { read: false }), { code: "attach_required" });
          for (const name of [
            "act",
            "write",
            "capability",
            "thread",
            "start",
            "continue",
            "environment",
          ]) {
            const result = yield* call(name);
            assert.deepEqual(result, { code: "attach_required" });
          }
          yield* policy.markAttached(scope.thread!.threadId);
          for (const name of [
            "act",
            "write",
            "capability",
            "thread",
            "start",
            "continue",
            "environment",
          ])
            assert.equal(yield* call(name), true);
        }).pipe(Effect.provide(server));
      }),
    ),
);

it.effect(
  "an unattached caller can request new child worktrees, check their status and cancel them",
  () =>
    scenario(({ cwd }) =>
      Effect.gen(function* () {
        yield* startParent(null);
        const policy = yield* Conversation.ConversationPolicy;
        yield* policy.allocate({
          threadId: scope.thread!.threadId,
          projectId: f.parent.thread.projectId,
          projectRoot: cwd,
        });
        const turn = yield* policy.startTurn(scope.thread!.threadId, "composition:turn");
        const server = Http.layerOrchestratorToolkit.pipe(
          Layer.provideMerge(Http.layerInProcessMcpServer),
          Layer.provide(HandoffTestkit.layerUnused),
          Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
          Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
          Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        );
        yield* Effect.gen(function* () {
          const launch = (request: Record<string, unknown>) =>
            callJson("delegate_task", scope, {
              task: "Read the source.",
              mode: "async",
              ...request,
            });
          for (const blocked of [
            {},
            { isolation: "shared" },
            { workspaceStrategy: { type: "existing_worktree", worktreePath: cwd } },
          ])
            assert.equal((yield* launch(blocked)).code, "attach_required");
          const threads = yield* Threads.ThreadManagementService;
          assert.isEmpty((yield* threads.getThreadProjection(scope.thread!.threadId)).subagents);
          for (const request of [
            { clientRequestId: "composition:isolated", isolation: "worktree" },
            {
              clientRequestId: "composition:explicit",
              workspaceStrategy: {
                type: "worktree" as const,
                branch: "test/child",
                baseRef: "main",
              },
            },
          ]) {
            const child = yield* launch(request);
            assert.isString(child.taskId, JSON.stringify(child));
            const childId = yield* decodeThreadId(child.childThreadId);
            const projection = yield* threads.getThreadProjection(childId);
            assert.isNull(yield* policy.lookup(childId));
            assert.equal(projection.runs[0]?.status, "preparing");
            assert.deepEqual(
              projection.runs[0]?.workspacePreparation,
              request.workspaceStrategy ?? {
                type: "worktree",
                baseRef: turn!.binding.commit,
                startFromOrigin: false,
              },
            );
            assert.equal((yield* launch(request)).taskId, child.taskId);
            const status = yield* callJson("task_status", scope, { taskId: child.taskId });
            assert.equal(status.taskId, child.taskId);
            const cancel = yield* callJson("task_cancel", scope, { taskId: child.taskId });
            assert.equal(cancel.taskId, child.taskId);
          }
          const parent = yield* threads.getThreadProjection(scope.thread!.threadId);
          assert.isNull(parent.thread.worktreePath);
          assert.lengthOf(parent.subagents, 2);
          assert.equal((yield* policy.lookup(parent.thread.id))?.state, "conversation");
        }).pipe(Effect.provide(server));
      }),
    ),
);

it.effect(
  "an unattached conversation can ask, show, message and link, but not share the project folder",
  () => {
    // The repository's main checkout first, as Git lists them.
    const registered: Array<string> = [];
    const git = Layer.mock(Git.GitVcsDriver)({
      findWorktreePath: (_root, worktreePath) =>
        Effect.succeed(registered.includes(worktreePath) ? worktreePath : null),
      listWorktreePaths: (_root, filter) =>
        Effect.succeed(
          typeof filter === "object"
            ? registered.slice(1).filter((worktree) => worktree === filter.linkedPath)
            : registered,
        ),
    });
    return scenario(
      ({ cwd }) =>
        Effect.gen(function* () {
          yield* startParent(null);
          const callerId = scope.thread!.threadId;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const threads = yield* Threads.ThreadManagementService;
          const policy = yield* Conversation.ConversationPolicy;
          const fs = yield* FileSystem.FileSystem;
          yield* policy.allocate({
            threadId: callerId,
            projectId: f.parent.thread.projectId,
            projectRoot: cwd,
          });
          const peerId = ThreadId.make("composition:message-target");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${peerId}`),
            createdBy: "user",
            creationSource: "web",
            threadId: peerId,
            projectId: f.parent.thread.projectId,
            title: "Peer",
            modelSelection: f.parent.thread.modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });

          const main = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
          const linked = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
          const attaching = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
          registered.push(main, linked, attaching, cwd);

          const reached = yield* Ref.make<ReadonlyArray<string>>([]);
          const reach = <A>(tool: string, result: A) =>
            Ref.update(reached, (calls) => [...calls, tool]).pipe(Effect.as(result));
          const issue = {
            projectId: f.parent.thread.projectId,
            tracker: IssueTrackerKind.make("github"),
            host: "github.com",
            scope: "synthetic/repo",
            key: "7",
          };
          const projects = yield* Projects.ProjectService;
          const dependencies = yield* Effect.context<Services>();
          // Fresh and provided to the calls too, or they would reuse the scenario's own service.
          const service = Layer.fresh(Mcp.layer).pipe(
            Layer.provide(
              Layer.mock(Secrets.SecretRequests)({
                savePasted: () => reach("request_secret", "/synthetic/secret"),
              }),
            ),
          );
          const server = Layer.mergeAll(
            Http.layerOrchestratorToolkit.pipe(
              Layer.provide(service),
              Layer.provide(HandoffTestkit.layerUnused),
              Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
              Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
              Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
            ),
            Http.layerMessageToolkit,
            Http.toolkitRegistration(UserResponseRequestToolkit, userResponseHandlers).pipe(
              Layer.provide(
                Layer.mock(UserResponse.UserResponseRequestMcpService)({
                  request: () =>
                    reach("t3_request_user_response", {
                      requestId: RuntimeRequestId.make("composition:ask"),
                      status: "pending" as const,
                      created: true,
                    }),
                }),
              ),
            ),
            Http.toolkitRegistration(HtmlRenderToolkit, HtmlHandlers.layerRender).pipe(
              Layer.provide(
                Layer.mock(HtmlRender.HtmlRender)({
                  publish: ({ title, height }) =>
                    reach("html_render", { attachmentId: "composition-page", title, height }),
                }),
              ),
            ),
            Http.toolkitRegistration(PullRequestsToolkit, PullRequestsHandlers.layer).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.mock(ReviewGuides.PullRequestReviewGuideService)({}),
                  Layer.mock(PullRequests.PullRequestService)({
                    pollsChecks: () => false,
                    addressedProject: (projectId) =>
                      projects.getById(projectId).pipe(Effect.map(Option.getOrThrow), Effect.orDie),
                  }),
                  Layer.mock(PullRequestSync.PullRequestSyncReactor)({
                    requestSync: () => Effect.void,
                  }),
                  Layer.mock(GitManager.GitManager)({}),
                  Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
                  Layer.mock(PullRequestWatches.PullRequestWatchService)({
                    setWatching: ({ watching }) =>
                      reach(watching ? "watch_pull_request" : "unwatch_pull_request", {
                        host: "github.com",
                        repository: "synthetic/repo",
                        number: 7,
                        url: "https://github.com/synthetic/repo/pull/7",
                        watching,
                        wasWatching: !watching,
                      }),
                  }),
                ),
              ),
            ),
            Http.toolkitRegistration(IssuesToolkit, IssuesHandlers.layer).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.mock(Issues.IssueService)({
                    resolveUrl: () => Effect.succeed({ ...issue, writable: true }),
                    linkMetadata: () =>
                      Effect.succeed({
                        displayKey: "#7",
                        title: "Synthetic issue",
                        url: "https://github.com/synthetic/repo/issues/7",
                      }),
                  }),
                  Layer.mock(ThreadIssues.ThreadIssueService)({
                    link: () => reach("link_issue", { alreadyLinked: false }),
                  }),
                ),
              ),
            ),
          ).pipe(
            Layer.provideMerge(Http.layerInProcessMcpServer),
            Layer.provide(Layer.succeedContext(dependencies)),
          );
          const caller: Invocation.McpInvocationScope = {
            ...scope,
            capabilities: new Set(["orchestration", "pull-requests", "issues"]),
          };
          const pullRequest = { url: "https://github.com/synthetic/repo/pull/7" };

          yield* Effect.gen(function* () {
            const invoke = (name: string, args: Record<string, unknown>) =>
              callJson(name, caller, args);
            const allowed: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
              [
                "t3_request_user_response",
                { instruction: "Pick a color.", clientRequestId: "composition:ask" },
              ],
              [
                "request_secret",
                { label: "Token", reason: "Synthetic.", value: "synthetic", delivery: "file" },
              ],
              ["html_render", { html: "<!doctype html><p>Hi</p>", title: "Page", height: 200 }],
              ["send_to_user", { message: "Hello." }],
              ["link_pull_request", pullRequest],
              ["watch_pull_request", pullRequest],
              ["unwatch_pull_request", pullRequest],
              ["link_issue", { url: "https://github.com/synthetic/repo/issues/7" }],
              ["t3_thread_send", { threadId: peerId, message: "Hello, peer.", mode: "queue" }],
            ];
            for (const [name, args] of allowed) {
              const result = yield* invoke(name, args);
              assert.isUndefined(result.code, `${name} returned ${JSON.stringify(result)}`);
            }
            assert.deepEqual(yield* Ref.get(reached), [
              "t3_request_user_response",
              "request_secret",
              "html_render",
              "watch_pull_request",
              "unwatch_pull_request",
              "link_issue",
            ]);
            assert.lengthOf(
              (yield* threads.getThreadProjection(callerId)).thread.pullRequests ?? [],
              1,
            );
            const delivered = (yield* threads.getThreadProjection(peerId)).messages;
            assert.lengthOf(delivered, 1);
            assert.match(delivered[0]!.text, /Hello, peer\.$/);

            // A child that would work in a folder this conversation shares still needs attachment.
            const handoff = yield* policy.reserveHandoff({
              threadId: callerId,
              requestId: "composition:attach",
              request: "{}",
              commit: "synthetic",
              baseRef: "main",
              startedFromOrigin: false,
            });
            yield* policy.updateHandoff(handoff, { phase: "checkout_created", path: attaching });
            const existing = (worktreePath: string) => ({
              workspaceStrategy: { type: "existing_worktree" as const, worktreePath },
            });
            for (const shared of [
              {},
              { isolation: "shared" },
              existing(cwd),
              existing(main),
              existing(attaching),
              // This server cannot tell which folders are shared in another environment.
              { ...existing(linked), target: { environmentId: "linked-synthetic" } },
            ]) {
              const refused = yield* invoke("delegate_task", {
                task: "Read the source.",
                mode: "async",
                ...shared,
              });
              assert.equal(refused.code, "attach_required", JSON.stringify([shared, refused]));
            }
            assert.equal(
              (yield* invoke("create_threads", { threads: [{ prompt: "Share my folder." }] })).code,
              "attach_required",
            );
            assert.isEmpty((yield* threads.getThreadProjection(callerId)).subagents);

            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
            VALUES(${f.parent.thread.projectId},'Delegation fixture',${cwd},'[]','2026-11-12T00:00:00Z','2026-11-12T00:00:00Z')`;
            const child = yield* invoke("delegate_task", {
              task: "Read the source.",
              mode: "async",
              clientRequestId: "composition:existing",
              ...existing(linked),
            });
            assert.isString(child.taskId, JSON.stringify(child));
            const childId = yield* decodeThreadId(child.childThreadId);
            const childRun = (yield* threads.getThreadProjection(childId)).runs[0];
            assert.deepEqual(childRun?.workspacePreparation, existing(linked).workspaceStrategy);
            assert.equal((yield* policy.lookup(callerId))?.state, "conversation");
          }).pipe(Effect.provide(Layer.merge(server, service)));
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      { git },
    );
  },
);

it.effect("an unattached conversation can use a page, but not upload this computer's files", () =>
  scenario(({ cwd }) =>
    Effect.gen(function* () {
      yield* startParent(null);
      const threadId = scope.thread!.threadId;
      const policy = yield* Conversation.ConversationPolicy;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* Config.ServerConfig;
      const binding = yield* policy.allocate({
        threadId,
        projectId: f.parent.thread.projectId,
        projectRoot: cwd,
      });
      const caller = { ...scope, capabilities: new Set(["preview"] as const) };
      const tabId = PreviewTabId.make("page-tab");
      const url = "http://127.0.0.1:4173/form";
      const status = { available: true, visible: false, tabId, url, title: "Form", loading: false };

      const recordingId = createPendingAttachmentId(".webm");
      yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(config.attachmentsDir, `${recordingId}.webm`),
        "synthetic video",
      );
      const downloadsRoot = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const tabDir = path.join(downloadsRoot, "page-tab");
      yield* fs.makeDirectory(tabDir);
      yield* fs.writeFileString(path.join(tabDir, "report.txt"), "synthetic report");

      // Answers as a browser host would. A saved download uses the real copy.
      const answerFor = (request: PreviewAutomationRequest): Effect.Effect<unknown> => {
        switch (request.operation) {
          case "evaluate":
            return Effect.succeed("Form");
          case "recordingStart":
            return Effect.succeed({ tabId, recording: true, startedAt: null });
          case "recordingStop":
            return Effect.succeed({
              id: "host-recording",
              tabId,
              path: "/host/recording.webm",
              mimeType: "video/webm",
              sizeBytes: 15,
              createdAt: "2026-12-31T00:00:00.000Z",
              uploadedAttachmentId: recordingId,
            });
          case "resize":
            return Effect.succeed({
              tabId,
              setting: { _tag: "fill" },
              viewport: { width: 800, height: 600 },
            });
          case "setColorScheme":
            return Effect.succeed({ tabId, colorScheme: "dark" });
          case "saveDownload":
            return Effect.promise(() =>
              saveDownloadToThread({
                attachmentsDir: config.attachmentsDir,
                downloadsRoot,
                tabDir,
                threadId: request.threadId,
                download: {
                  id: "1b0e1c52-6f0c-4f0e-9a55-3f1f3a1f0c11",
                  fileName: "report.txt",
                  path: path.join(tabDir, "report.txt"),
                  sizeBytes: 16,
                },
              }),
            );
          default:
            return Effect.succeed(status);
        }
      };
      const requests: Array<PreviewAutomationRequest> = [];
      const pages = Layer.mergeAll(
        PreviewAutomationBroker.layer,
        Layer.effect(Preview.PreviewManager, Preview.make),
      );
      const server = Layer.mergeAll(
        Http.toolkitRegistration(PreviewStandardToolkit, PreviewHandlers.layerStandard),
        Http.toolkitRegistration(PreviewControlsToolkit, PreviewControlsHandlers.layer),
      ).pipe(Layer.provideMerge(Layer.merge(Http.layerInProcessMcpServer, pages)));

      yield* Effect.gen(function* () {
        const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
        const connected = yield* Deferred.make<void>();
        const events = yield* broker.connect({
          clientId: "page-host",
          environmentId: scope.environmentId,
          supportedOperations: [...PREVIEW_AUTOMATION_SERVER_OPERATIONS],
        });
        yield* Stream.runForEach(events, (event) => {
          if (event.type === "connected") return Deferred.succeed(connected, undefined);
          requests.push(event.request);
          return answerFor(event.request).pipe(
            Effect.flatMap((result) =>
              broker.respond({
                clientId: "page-host",
                connectionId: event.connectionId,
                requestId: event.request.requestId,
                ok: true,
                result,
              }),
            ),
          );
        }).pipe(Effect.forkScoped);
        yield* Deferred.await(connected);

        const invoke = (name: string, args: Record<string, unknown>) =>
          callJson(name, caller, args);
        const ref = { locator: "aria-ref=e1" };
        for (const [name, args] of [
          ["preview_open", { url, open: false }],
          ["preview_navigate", { url }],
          ["preview_select_tab", { tabId }],
          ["preview_dialog", { accept: false }],
          ["preview_resize", { mode: "fill" }],
          ["preview_set_appearance", { colorScheme: "dark" }],
          ["preview_act", { action: "click", ...ref }],
          ["preview_act", { action: "type", text: "Synthetic", ...ref }],
          ["preview_act", { action: "upload", paths: [] }],
          ["preview_evaluate", { expression: "document.title" }],
          ["preview_recording_start", {}],
          ["preview_private_sign_in", { tabId }],
        ] as const) {
          const result = yield* invoke(name, args);
          assert.isUndefined(result.code, `${name}: ${JSON.stringify(result)}`);
        }

        // Files the page hands over land in the thread's attachments, not its working folder.
        for (const [name, args, content] of [
          ["preview_recording_stop", {}, "synthetic video"],
          ["preview_save_download", { downloadId: "synthetic" }, "synthetic report"],
        ] as const) {
          const saved = yield* invoke(name, args);
          assert.isString(saved.path, `${name}: ${JSON.stringify(saved)}`);
          assert.equal(path.dirname(String(saved.path)), config.attachmentsDir);
          assert.equal(yield* fs.readFileString(String(saved.path)), content);
        }
        assert.isEmpty(yield* fs.readDirectory(binding.path));

        const manager = yield* Preview.PreviewManager;
        const opened = yield* manager.open({ threadId, url });
        assert.deepEqual(yield* invoke("t3_preview_close", { tabId: opened.tabId }), {});
        assert.isEmpty((yield* manager.list({ threadId })).sessions);

        // Upload reads files from this computer, so it still needs the checkout.
        const upload = { action: "upload", paths: [path.join(cwd, "notes.txt")], ...ref };
        const before = requests.length;
        assert.match(
          yield* callText("preview_act", caller, upload),
          /^attach_required: call t3_worktree_handoff/,
        );
        assert.lengthOf(requests, before);

        // Nothing else about the caller is relaxed.
        assert.notMatch(yield* callText("preview_open", scope, { url }), /^\s*\{/);
        assert.lengthOf(requests, before);
        assert.equal((yield* policy.lookup(threadId))?.state, "conversation");

        yield* policy.markAttached(threadId);
        const uploaded = yield* invoke("preview_act", upload);
        assert.isUndefined(uploaded.code, JSON.stringify(uploaded));
        assert.equal(requests[before]?.operation, "upload");
      }).pipe(Effect.scoped, Effect.provide(server));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  ),
);

it.effect("task_status exposes captured attempt provenance after the provider row changes", () =>
  scenario(() =>
    Effect.gen(function* () {
      const sink = yield* Sink.EventSinkV2;
      yield* sink.write({
        events: [
          f.event("thread.created", f.parent.thread.id, f.parent.thread),
          f.event("run.created", f.parent.thread.id, f.parent.runs[0]!),
          f.event("subagent.updated", f.parent.thread.id, f.task),
          f.event("thread.created", f.child.thread.id, f.child.thread),
          f.event("provider-thread.updated", f.child.thread.id, {
            ...f.provider,
            nativeThreadRef: { ...f.provider.nativeThreadRef!, nativeId: "replacement-native" },
          }),
          f.event("run.created", f.child.thread.id, f.run),
          f.event("run-attempt.created", f.child.thread.id, f.attempt),
          f.event("provider-turn.updated", f.child.thread.id, f.child.providerTurns[0]!),
          f.event("context-transfer.created", f.child.thread.id, f.child.contextTransfers[0]!),
        ],
      });
      const service = yield* Mcp.OrchestratorMcpService;
      const result = yield* service.taskStatus(scope, f.task.id);
      assert.deepEqual(result.nativeSession, {
        nativeSessionId: "original-native",
        sourceRunId: f.run.id,
        sourceAttemptId: f.attempt.id,
        evidence: "attempt",
      });
      const { nativeThreadId: _capture, ...uncaptured } = f.attempt;
      yield* sink.write({
        events: [f.event("run-attempt.updated", f.child.thread.id, uncaptured)],
      });
      assert.isUndefined((yield* service.taskStatus(scope, f.task.id)).nativeSession);
    }),
  ),
);

it.effect("linked workstream assignment carries the source definition after caller admission", () =>
  scenario(({ cwd }) =>
    Effect.gen(function* () {
      yield* startParent(cwd);
      const personal = yield* Personal.PersonalWorkstreams;
      const created = yield* personal.create({ id: "composition", name: "Source workstream" });
      const forwarded = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const assignment = Toolkit.make(
        Tool.make("t3_thread_workstream_set", {
          ...probe,
          parameters: Schema.Struct({
            environmentId: OrchestratorMcpEnvironmentTarget,
            workstreamId: Schema.NullOr(Schema.String),
          }),
        }),
      );
      const handlers = Access.toLayer(assignment, {
        t3_thread_workstream_set: Access.writesThreads(
          () => [],
          () => Effect.die("This assignment must run in its linked environment."),
        ),
      });
      const server = Http.toolkitRegistration(assignment, handlers).pipe(
        Layer.provideMerge(Http.layerInProcessMcpServer),
        Layer.provide(
          Layer.mock(PeerForwarding.PeerForwarding)({
            call: (_scope, _tool, _environmentId, params) =>
              Ref.update(forwarded, (calls) => [...calls, params]).pipe(Effect.as(true as never)),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const mcp = yield* McpServer.McpServer;
        const invoke = (workstreamId: string | null) =>
          mcp
            .callTool({
              name: "t3_thread_workstream_set",
              arguments: { environmentId: "linked-synthetic", workstreamId },
            })
            .pipe(
              Effect.provideService(Invocation.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, client),
            );
        yield* invoke("composition");
        assert.deepEqual(yield* Ref.get(forwarded), [
          {
            environmentId: "linked-synthetic",
            workstreamId: "composition",
            workstream: created.workstream,
          },
        ]);
        yield* invoke(null);
        assert.deepEqual((yield* Ref.get(forwarded))[1], {
          environmentId: "linked-synthetic",
          workstreamId: null,
        });
        const policy = yield* Conversation.ConversationPolicy;
        yield* policy.allocate({
          threadId: scope.thread!.threadId,
          projectId: f.parent.thread.projectId,
          projectRoot: cwd,
        });
        yield* invoke("composition");
        assert.lengthOf(yield* Ref.get(forwarded), 2);
      }).pipe(Effect.provide(server));
    }),
  ),
);

it.effect(
  "allowUnattachedConversation permits actsAsCaller and writesThreads for unattached conversations while keeping other guards",
  () =>
    scenario(({ cwd }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const policy = yield* Conversation.ConversationPolicy;
        const supervisedId = ThreadId.make("composition:conversation-supervised");
        const endedId = ThreadId.make("composition:conversation-ended");
        const targetId = ThreadId.make("composition:target-full-access");

        const createThread = (input: {
          readonly threadId: ThreadId;
          readonly title: string;
          readonly runtimeMode: "approval-required" | "full-access";
          readonly worktreePath: string | null;
          readonly startRun: boolean;
        }) =>
          Effect.gen(function* () {
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create:${input.threadId}`),
              createdBy: "user",
              creationSource: "web",
              threadId: input.threadId,
              projectId: f.parent.thread.projectId,
              title: input.title,
              modelSelection: f.parent.thread.modelSelection,
              runtimeMode: input.runtimeMode,
              interactionMode: "default",
              branch: null,
              worktreePath: input.worktreePath,
            });
            if (input.startRun) {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`start:${input.threadId}`),
                createdBy: "user",
                creationSource: "web",
                threadId: input.threadId,
                messageId: MessageId.make(`message:${input.threadId}`),
                text: "Start run.",
                attachments: [],
                dispatchMode: { type: "start_immediately" },
              });
            }
          });

        yield* createThread({
          threadId: scope.thread!.threadId,
          title: "Conversation full-access",
          runtimeMode: "full-access",
          worktreePath: null,
          startRun: true,
        });
        yield* createThread({
          threadId: supervisedId,
          title: "Conversation supervised",
          runtimeMode: "approval-required",
          worktreePath: null,
          startRun: true,
        });
        yield* createThread({
          threadId: endedId,
          title: "Conversation ended",
          runtimeMode: "full-access",
          worktreePath: null,
          startRun: false,
        });
        yield* createThread({
          threadId: targetId,
          title: "Target full-access",
          runtimeMode: "full-access",
          worktreePath: cwd,
          startRun: false,
        });

        for (const threadId of [scope.thread!.threadId, supervisedId, endedId]) {
          yield* policy.allocate({
            threadId,
            projectId: f.parent.thread.projectId,
            projectRoot: cwd,
          });
        }

        const forwarded = yield* Ref.make<ReadonlyArray<string>>([]);
        const unattachedProbe = Toolkit.make(
          Tool.make("act_default", probe).annotate(hidden, Invocation.hiddenFromOutsideClients),
          Tool.make("act_unattached", probe).annotate(hidden, Invocation.hiddenFromOutsideClients),
          Tool.make("write_thread_default", {
            ...probe,
            parameters: Schema.Struct({
              environmentId: OrchestratorMcpEnvironmentTarget,
              threadId: Schema.optional(ThreadId),
            }),
          }),
          Tool.make("write_thread_unattached", {
            ...probe,
            parameters: Schema.Struct({
              environmentId: OrchestratorMcpEnvironmentTarget,
              threadId: Schema.optional(ThreadId),
            }),
          }),
        );
        const handlers = Access.toLayer(unattachedProbe, {
          act_default: Access.actsAsCaller(answer),
          act_unattached: Access.actsAsCaller(answer, { allowUnattachedConversation: true }),
          write_thread_default: Access.writesThreads((input) => [input.threadId], answer),
          write_thread_unattached: Access.writesThreads((input) => [input.threadId], answer, {
            allowUnattachedConversation: true,
          }),
        });
        const server = Http.toolkitRegistration(unattachedProbe, handlers).pipe(
          Layer.provideMerge(Http.layerInProcessMcpServer),
          Layer.provide(
            Layer.mock(PeerForwarding.PeerForwarding)({
              call: (_scope, tool, environmentId) =>
                Ref.update(forwarded, (calls) => [...calls, `${tool.name}@${environmentId}`]).pipe(
                  Effect.as(true as never),
                ),
            }),
          ),
        );

        const threadScope = (threadId: ThreadId): Invocation.McpInvocationScope => ({
          ...scope,
          requestNamespace: `provider:${threadId}`,
          thread: {
            threadId,
            providerSessionId: `credential:${threadId}`,
            providerInstanceId: scope.thread!.providerInstanceId,
          },
        });
        const readOnlyScope: Invocation.McpInvocationScope = {
          environmentId: scope.environmentId,
          requestNamespace: "client:read-only",
          thread: undefined,
          client: { sessionId: "client-ro", label: "Read-only", access: "read-only" },
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        };

        const callWithScope = (
          name: string,
          callerScope: Invocation.McpInvocationScope,
          args: Record<string, unknown> = {},
        ) =>
          McpServer.McpServer.pipe(
            Effect.flatMap((mcp) => mcp.callTool({ name, arguments: args })),
            Effect.flatMap(({ content }) =>
              decodeToolResult(
                content.map((part) => (part.type === "text" ? part.text : "")).join(""),
              ),
            ),
            Effect.provideService(Invocation.McpInvocationContext, callerScope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

        yield* Effect.gen(function* () {
          // Default wrappers still require checkout attachment.
          assert.deepEqual(yield* callWithScope("act_default", scope), { code: "attach_required" });
          assert.deepEqual(yield* callWithScope("write_thread_default", scope), {
            code: "attach_required",
          });
          assert.deepEqual(
            yield* callWithScope("write_thread_default", scope, {
              environmentId: "linked-synthetic",
            }),
            { code: "attach_required" },
          );
          assert.isEmpty(yield* Ref.get(forwarded));

          // Opt-in wrappers allow unattached conversation callers locally and on remote forwarding.
          assert.equal(yield* callWithScope("act_unattached", scope), true);
          assert.equal(yield* callWithScope("write_thread_unattached", scope), true);
          assert.equal(
            yield* callWithScope("write_thread_unattached", scope, {
              environmentId: "linked-synthetic",
            }),
            true,
          );
          assert.deepEqual(yield* Ref.get(forwarded), ["write_thread_unattached@linked-synthetic"]);

          // Read-only client, non-live caller, and mode-limit guards remain enforced.
          assert.deepEqual(yield* callWithScope("write_thread_unattached", readOnlyScope), {
            code: "capability_denied",
          });
          assert.deepEqual(
            yield* callWithScope("write_thread_unattached", readOnlyScope, {
              environmentId: "linked-synthetic",
            }),
            { code: "capability_denied" },
          );
          assert.deepEqual(yield* callWithScope("act_unattached", threadScope(endedId)), {
            code: "parent_not_active",
          });
          assert.deepEqual(yield* callWithScope("write_thread_unattached", threadScope(endedId)), {
            code: "parent_not_active",
          });
          assert.deepEqual(
            yield* callWithScope("write_thread_unattached", threadScope(endedId), {
              environmentId: "linked-synthetic",
            }),
            { code: "parent_not_active" },
          );
          assert.deepEqual(
            yield* callWithScope("write_thread_unattached", threadScope(supervisedId), {
              threadId: targetId,
            }),
            { code: "runtime_mode_escalation_denied" },
          );
          assert.deepEqual(yield* Ref.get(forwarded), ["write_thread_unattached@linked-synthetic"]);
        }).pipe(Effect.provide(server));
      }),
    ),
);

it.effect(
  "an owner-selected agent settle resolves as the owner's own, and every other agent settle does not",
  () =>
    scenario(
      ({ cwd }) =>
        Effect.gen(function* () {
          yield* startParent(cwd);
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const threads = yield* Threads.ThreadManagementService;
          const origins = yield* SettlementOrigins.SettlementOrigins.pipe(
            Effect.provide(SettlementOrigins.layer),
          );
          const createPeer = Effect.fnUntraced(function* (name: string) {
            const threadId = ThreadId.make(`composition:owner-selected:${name}`);
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create:${threadId}`),
              createdBy: "user",
              creationSource: "web",
              threadId,
              projectId: f.parent.thread.projectId,
              title: name,
              modelSelection: f.parent.thread.modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: cwd,
            });
            return threadId;
          });
          const originOf = Effect.fnUntraced(function* (threadId: ThreadId) {
            const { settledAt } = (yield* threads.getThreadProjection(threadId)).thread;
            assert.isNotNull(settledAt);
            const { items } = yield* origins.resolve({
              items: [{ threadId, settledAtMs: DateTime.toEpochMillis(settledAt!) }],
            });
            return items[0]?.origin;
          });
          const organize = (args: Record<string, unknown>) =>
            callJson("t3_thread_organize", scope, args);
          const server = Http.layerThreadToolkit.pipe(
            Layer.provideMerge(Http.layerInProcessMcpServer),
            Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
            Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
          );

          yield* Effect.gen(function* () {
            const chosen = yield* createPeer("chosen");
            yield* GuardStore.insertHold({
              threadId: chosen,
              holdId: "guard-peer",
              clientRequestId: undefined,
              requestDigest: undefined,
              createdAt: "1970-01-01T00:00:00.000Z",
              expiresAt: "2999-01-01T00:00:00.000Z",
              payload: {
                environmentId: scope.environmentId,
                origin: { channel: "interactive_ui", originLabel: "Test", isVoice: false },
                items: [
                  {
                    itemId: "workspace",
                    effectDigest: "a".repeat(64),
                    title: "Remove workspace",
                    shortExplanation: "No backup",
                    reversibility: "irreversible",
                  },
                ],
              },
            });
            for (const flag of [{}, { ownerSelected: false }]) {
              const blocked = yield* organize({ threadId: chosen, action: "settle", ...flag });
              assert.equal(blocked.code, "orchestration_error");
              assert.isNull((yield* threads.getThreadProjection(chosen)).thread.settledAt);
            }
            assert.isNumber(
              (yield* organize({ threadId: chosen, action: "settle", ownerSelected: true }))
                .sequence,
            );
            assert.equal(yield* originOf(chosen), "client");
            assert.deepEqual(
              yield* GuardStore.pendingIds(chosen, DateTime.formatIso(yield* DateTime.now)),
              ["guard-peer"],
            );

            for (const [name, flag] of [
              ["ordinary", {}],
              ["declined", { ownerSelected: false }],
            ] as const) {
              const threadId = yield* createPeer(name);
              yield* organize({ threadId, action: "settle", ...flag });
              assert.equal(yield* originOf(threadId), "other");
            }

            // A rejected settle leaves the thread's next settlement unmarked.
            const rejected = yield* createPeer("rejected");
            yield* organize({ threadId: rejected, action: "archive" });
            const refusal = yield* organize({
              threadId: rejected,
              action: "settle",
              ownerSelected: true,
            });
            assert.isString(refusal.code);
            yield* organize({ threadId: rejected, action: "unarchive" });
            yield* organize({ threadId: rejected, action: "settle" });
            assert.equal(yield* originOf(rejected), "other");

            const callerId = scope.thread!.threadId;
            for (const target of [{}, { threadId: callerId }]) {
              const self = yield* organize({ ...target, action: "settle", ownerSelected: true });
              assert.equal(self.code, "invalid_request");
              assert.include(String(self.message), "calling thread");
            }
            const caller = (yield* threads.getThreadProjection(callerId)).thread;
            assert.isNull(caller.selfSettlement ?? null);
            assert.isNull(caller.settledAt);

            const other = yield* createPeer("wrong-action");
            for (const action of ["pin", "archive", "snooze"]) {
              const wrong = yield* organize({ threadId: other, action, ownerSelected: true });
              assert.equal(wrong.code, "invalid_request");
              assert.include(String(wrong.message), "only to action settle");
            }
            const untouched = (yield* threads.getThreadProjection(other)).thread;
            assert.isNull(untouched.pinnedAt ?? null);
            assert.isNull(untouched.archivedAt);
            assert.isNull(untouched.snoozedUntil ?? null);
          }).pipe(Effect.provide(server));
        }),
      { isMcpCallerAttached: () => Effect.succeed(true) },
    ),
);

it.effect(
  "registered t3_thread_organize, t3_thread_settle, and t3_thread_settlement_restore succeed for unattached conversation workspaces",
  () =>
    scenario(
      ({ cwd }) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sink = yield* Sink.EventSinkV2;
          const threads = yield* Threads.ThreadManagementService;
          const policy = yield* Conversation.ConversationPolicy;

          const organizeCallerId = ThreadId.make("composition:unattached-organize");
          const settleCallerId = ThreadId.make("composition:unattached-settle");
          const peerId = ThreadId.make("composition:unattached-peer");
          const now = DateTime.makeUnsafe("2026-10-25T20:00:00.000Z");

          const seedActiveConversationThread = (threadId: ThreadId, credentialId: string) =>
            Effect.gen(function* () {
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`create:${threadId}`),
                createdBy: "user",
                creationSource: "web",
                threadId,
                projectId: f.parent.thread.projectId,
                title: `Thread ${threadId}`,
                modelSelection: f.parent.thread.modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
              });
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`start:${threadId}`),
                createdBy: "user",
                creationSource: "web",
                threadId,
                messageId: MessageId.make(`user:${threadId}`),
                text: "Finish and settle.",
                attachments: [],
                dispatchMode: { type: "start_immediately" },
              });
              const binding = yield* policy.allocate({
                threadId,
                projectId: f.parent.thread.projectId,
                projectRoot: cwd,
              });
              const initial = yield* threads.getThreadProjection(threadId);
              const run = initial.runs[0]!;
              const provider = initial.providerThreads[0]!;
              const providerSessionId =
                provider.providerSessionId ?? ProviderSessionId.make(`native-session:${threadId}`);
              yield* sink.write({
                events: [
                  {
                    id: EventId.make(`provider-thread:${threadId}`),
                    type: "provider-thread.updated",
                    threadId,
                    occurredAt: now,
                    payload: {
                      ...provider,
                      providerSessionId,
                      updatedAt: now,
                    },
                  },
                  {
                    id: EventId.make(`provider-session:${threadId}`),
                    type: "provider-session.attached",
                    threadId,
                    occurredAt: now,
                    payload: {
                      id: providerSessionId,
                      driver: provider.driver,
                      providerInstanceId: provider.providerInstanceId,
                      status: "running",
                      cwd: binding.path,
                      model: f.parent.thread.modelSelection.model,
                      capabilities: CodexProviderCapabilities,
                      createdAt: now,
                      updatedAt: now,
                      lastError: null,
                    },
                  },
                ],
              });
              const callerScope: Invocation.McpInvocationScope = {
                environmentId: scope.environmentId,
                requestNamespace: `provider:${threadId}`,
                thread: {
                  threadId,
                  providerSessionId: credentialId,
                  providerInstanceId: provider.providerInstanceId,
                },
                client: undefined,
                capabilities: new Set(["orchestration"]),
                issuedAt: 0,
              };
              return { callerScope, runId: run.id };
            });

          const organizeCaller = yield* seedActiveConversationThread(
            organizeCallerId,
            "credential:organize",
          );
          const settleCaller = yield* seedActiveConversationThread(
            settleCallerId,
            "credential:settle",
          );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${peerId}`),
            createdBy: "user",
            creationSource: "web",
            threadId: peerId,
            projectId: f.parent.thread.projectId,
            title: "Peer conversation thread",
            modelSelection: f.parent.thread.modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* policy.allocate({
            threadId: peerId,
            projectId: f.parent.thread.projectId,
            projectRoot: cwd,
          });

          const settlementRestoreLayer = Http.toolkitRegistration(
            SettlementRestoreToolkit,
            SettlementRestoreHandlersLive,
          ).pipe(Layer.provide(SettlementRestore.layer));
          const server = Layer.mergeAll(
            Http.layerThreadToolkit,
            Http.layerOrchestratorToolkit,
            settlementRestoreLayer,
          ).pipe(
            Layer.provideMerge(Http.layerInProcessMcpServer),
            Layer.provide(ContinuityRuntime.layer),
            Layer.provide(HandoffTestkit.layerUnused),
            Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
            Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
            Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
            Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
          );

          yield* Effect.gen(function* () {
            // Other MCP writes still refuse the unattached conversation caller.
            assert.equal(
              (yield* callJson("t3_thread_update", organizeCaller.callerScope, {
                action: "rename",
                threadId: peerId,
                title: "Blocked without handoff",
              })).code,
              "attach_required",
            );

            // 1. Settle another thread via t3_thread_organize without t3_worktree_handoff.
            const peerSettled = yield* callJson("t3_thread_organize", organizeCaller.callerScope, {
              threadId: peerId,
              action: "settle",
            });
            assert.isNumber(peerSettled.sequence);
            assert.isNotNull((yield* threads.getThreadProjection(peerId)).thread.settledAt);

            // 2. Inspect and restore that settlement via t3_thread_settlement_restore.
            const inspected = yield* callJson(
              "t3_thread_settlement_restore",
              organizeCaller.callerScope,
              { action: "inspect", threadId: peerId },
            );
            assert.equal(inspected.action, "inspect");
            assert.equal(inspected.status, "restorable");
            const record = inspected.record as { readonly settleCommandId: string };
            assert.isString(record.settleCommandId);

            const restored = yield* callJson(
              "t3_thread_settlement_restore",
              organizeCaller.callerScope,
              {
                action: "restore",
                threadId: peerId,
                settleCommandId: record.settleCommandId,
                clientRequestId: "restore-unattached-peer",
              },
            );
            assert.equal(restored.action, "restore");
            assert.equal(restored.outcome, "restored");
            assert.isNull((yield* threads.getThreadProjection(peerId)).thread.settledAt);

            // 3. Re-settle and unsettle the peer thread via t3_thread_organize.
            assert.isNumber(
              (yield* callJson("t3_thread_organize", organizeCaller.callerScope, {
                threadId: peerId,
                action: "settle",
              })).sequence,
            );
            assert.isNotNull((yield* threads.getThreadProjection(peerId)).thread.settledAt);
            assert.isNumber(
              (yield* callJson("t3_thread_organize", organizeCaller.callerScope, {
                threadId: peerId,
                action: "unsettle",
              })).sequence,
            );
            assert.isNull((yield* threads.getThreadProjection(peerId)).thread.settledAt);

            // 4. Self-settle an unattached conversation thread via t3_thread_organize.
            const organizeSelf = yield* callJson("t3_thread_organize", organizeCaller.callerScope, {
              action: "settle",
            });
            assert.deepEqual(organizeSelf, { settlesWhenTurnEnds: true });
            assert.equal(
              (yield* threads.getThreadProjection(organizeCallerId)).thread.selfSettlement?.runId,
              organizeCaller.runId,
            );

            // 5. Self-settle an unattached conversation thread via t3_thread_settle.
            const directSelf = yield* callJson("t3_thread_settle", settleCaller.callerScope, {
              clientRequestId: "unattached-self-settle",
            });
            assert.deepEqual(directSelf, {
              status: "accepted",
              threadId: settleCallerId,
              runId: settleCaller.runId,
              clientRequestId: "unattached-self-settle",
            });
            assert.equal(
              (yield* threads.getThreadProjection(settleCallerId)).thread.selfSettlement?.runId,
              settleCaller.runId,
            );

            // Both callers remained unattached conversation workspaces throughout.
            assert.equal((yield* policy.lookup(organizeCallerId))?.state, "conversation");
            assert.equal((yield* policy.lookup(settleCallerId))?.state, "conversation");
            assert.isNull(
              (yield* threads.getThreadProjection(organizeCallerId)).thread.worktreePath,
            );
            assert.isNull((yield* threads.getThreadProjection(settleCallerId)).thread.worktreePath);
          }).pipe(Effect.provide(server));
        }),
      { isMcpCallerAttached: () => Effect.succeed(true) },
    ),
);
