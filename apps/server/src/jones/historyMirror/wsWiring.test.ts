/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// Settings → Connections reaches the history mirror over /ws. These tests drive the real Ws.layer
// with the mirror provided the way server.ts provides it: to the route layers, not to
// HttpRouter.serve. A per-socket `Effect.serviceOption(HistoryMirror)` cannot see a service that
// only the route layer's construction received, and its `R = never` hides that from the compiler.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Binds the /ws server to a loopback port.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  VcsProcessSpawnError,
  WsRpcGroup,
} from "@t3tools/contracts";
import { HistoryMirrorError } from "@t3tools/contracts/jones/historyMirror";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySessions from "../../provider/AcpRegistrySessions.ts";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as AgentMcpServers from "../../mcp/AgentMcpServers.ts";
import * as AgentSessionImporter from "../../project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "../../project/AgentSessionScanner.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";
import * as AntigravityInstallation from "../../provider/AntigravityInstallation.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as BuiltInDrivers from "../../sourceControl/builtInDrivers.ts";
import * as CheckpointDiffQuery from "../../checkpointing/CheckpointDiffQuery.ts";
import * as CodexInstallation from "../../provider/CodexInstallation.ts";
import * as CommandOutputHub from "../../orchestration-v2/CommandOutputHub.ts";
import * as DatabaseStorage from "../../persistence/DatabaseStorage.ts";
import * as DeviceService from "../../device/DeviceService.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as EnvironmentTheme from "../../environmentTheme.ts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as FeedbackStore from "../../feedback/FeedbackStore.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import * as GuestShareService from "../../guest/GuestShareService.ts";
import * as HostResources from "../../resourceTelemetry/HostResources.ts";
import * as IssueService from "../../issue/IssueService.ts";
import * as IssueTrackerConnections from "../../issue/IssueTrackerConnections.ts";
// oxlint-disable-next-line t3code/no-layout-command-approval-writes -- Like ws.test.ts, this client stands in for a person's session; the writes service is only an unused mock.
import * as LayoutCommandApprovalWrites from "../../workspace/LayoutCommandApprovalWrites.ts";
import * as McpAppRequests from "../../mcpApps/McpAppRequests.ts";
import * as McpSignIn from "../../mcpApps/McpSignIn.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import * as NativeChildWorkQuery from "../../orchestration-v2/NativeChildWorkQuery.ts";
import * as NpmRelease from "../../cloud/npmRelease.ts";
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as OtlpEndpointCheck from "../../observability/OtlpEndpointCheck.ts";
import * as PairingGrantStore from "../../auth/PairingGrantStore.ts";
import * as PeerClientPairing from "../../peer/PeerClientPairing.ts";
import * as PeerLinkRequests from "../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerThreadRelay from "../../peer/PeerThreadRelay.ts";
import * as PersonalWorkstreams from "../../jones/workstreams/personal/service.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as PreviewManager from "../../preview/Manager.ts";
import * as ProcessDiagnostics from "../../diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "../../diagnostics/ProcessResourceMonitor.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as ProjectEnrichment from "../../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderAuthService from "../../provider/ProviderAuthService.ts";
import * as ProviderInstallation from "../../provider/providerInstallation.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderMaintenanceRunner from "../../provider/providerMaintenanceRunner.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as PullRequestReviewGuideService from "../../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import * as PullRequestSyncReactor from "../../orchestration-v2/PullRequestSyncReactor.ts";
import * as QueueCompatibility from "../../orchestration-v2/QueueCompatibility.ts";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as ResourceTelemetry from "../../resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "../../review/ReviewService.ts";
import * as ScheduledTasks from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretCheck from "../../secrets/SecretCheck.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as ServerLifecycleEvents from "../../serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "../../serverRuntimeStartup.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerSelfUpdate from "../../cloud/selfUpdate.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import { mockSessionInvalidation } from "../auth/SessionInvalidation.testkit.ts";
import * as SettlementOrigins from "../../jones/settlementOrigins/SettlementOrigins.ts";
import * as ShellMaterialization from "../../jones/orchestration/shellMaterialization.ts";
import * as SourceControlDiscovery from "../../sourceControl/SourceControlDiscovery.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as SourceControlSignIn from "../../sourceControl/SourceControlSignIn.ts";
import * as StorageCleanup from "../../storageCleanup.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as TextGenerators from "../../textGeneration/TextGenerators.ts";
import * as ThreadHandoff from "../../peer/handoff/ThreadHandoff.ts";
import * as ThreadIssueService from "../../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import { ThreadWorktreeRestore } from "../../workspace/restoreMissingWorktree.ts";
import * as TokenAccountingService from "../../tokenAccounting/TokenAccountingService.ts";
import * as TraceDiagnostics from "../../diagnostics/TraceDiagnostics.ts";
import * as TriageService from "../../triage/TriageService.ts";
import * as UsageService from "../../usage/UsageService.ts";
import * as VcsProvisioningService from "../../vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "../../vcs/VcsStatusBroadcaster.ts";
import * as WorkflowRuntime from "../../workflows/WorkflowRuntime.ts";
import * as Workflows from "../../workflows/Workflows.ts";
import * as WorkspaceEntries from "../../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../../workspace/WorkspaceFileSystem.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import { WorkstreamFleetWorker } from "../../jones/workstreams/personal/fleetWorker.ts";
import * as WorktreeSetupTracker from "../../project/WorktreeSetupTracker.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ThreadWorkspaceService from "../../project/ThreadWorkspaceService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "../../usage/UsageLimitSources.ts";
import * as ExternalLauncher from "../../process/externalLauncher.ts";
import * as RemoteOpenTargets from "../../environment/RemoteOpenTargets.ts";
import * as DirectEndpoints from "../../environment/DirectEndpoints.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ServerBrowser from "../../preview/ServerBrowser.ts";
import * as ServerConfigModule from "../../config.ts";
import * as Keybindings from "../../keybindings.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "../../assets/WorkspacePreviewRevisions.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";

import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Ws from "../../ws.ts";
import { unusedCorePorts } from "../testing/UnusedCorePorts.testkit.ts";
import * as HistoryMirrorRegistration from "./registration.ts";

const layerUnusedWsServices = Layer.mergeAll(
  Layer.mock(PersonalWorkstreams.PersonalWorkstreams)({}),
  Layer.mock(WorkstreamFleetWorker)({}),
  Layer.mock(BuiltInDrivers.SourceControlDrivers)({ kinds: [], loaded: () => [] }),
  Layer.mock(DocumentText.DocumentText)({}),
  Layer.mock(ShellMaterialization.ShellMaterialization)({}),
  Layer.mock(PeerLinks.PeerLinks)({}),
  Layer.mock(QueueCompatibility.QueueCompatibility)({}),
  Layer.mock(SettlementOrigins.SettlementOrigins)({}),
  Layer.mock(TokenAccountingService.TokenAccountingService)({ isAvailable: Effect.succeed(false) }),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.mock(SecretCheck.SecretCheck)({}),
  Layer.mock(WorkspacePaths.WorkspacePaths)({}),
  Layer.mock(TraceDiagnostics.TraceDiagnostics)({}),
  Layer.mock(TriageService.TriageService)({}),
  Layer.mock(TextGenerators.TextGenerators)({}),
  Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
  Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
  Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({}),
  Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({}),
  Layer.mock(AcpRegistrySessions.AcpRegistrySessions)({}),
  Layer.mock(AgentSessionImporter.AgentSessionImporter)({}),
  Layer.mock(AgentSessionScanner.AgentSessionScanner)({}),
  Layer.mock(AnalyticsService.AnalyticsService)({}),
  Layer.mock(AntigravityInstallation.AntigravityInstallation)({
    managedDirectory: "/unused",
    supported: true,
  }),
  Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
  Layer.mock(CheckpointDiffQuery.CheckpointDiffQuery)({}),
  Layer.mock(NativeChildWorkQuery.NativeChildWorkQuery)({}),
  Layer.mock(CommandOutputHub.CommandOutputHub)({}),
  ThreadViewers.layer,
  Layer.mock(CodexInstallation.CodexInstallation)({ managedDirectory: "/unused" }),
  Layer.mock(DeviceService.DeviceService)({}),
  Layer.mock(EnvironmentTheme.EnvironmentThemeService)({}),
  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
  Layer.mock(HostResources.HostResources)({}),
  Layer.mock(McpAppRequests.McpAppRequests)({}),
  Layer.mock(McpSignIn.McpSignIn)({}),
  Layer.mock(AgentMcpServers.AgentMcpServers)({}),
  Layer.mock(ModelManifest.ModelManifest)({}),
  Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({}),
  Layer.mock(Orchestrator.OrchestratorV2)(unusedCorePorts()),
  Layer.mock(OtlpEndpointCheck.OtlpEndpointCheck)({}),
  Layer.mock(PairingGrantStore.PairingGrantStore)({}),
  Layer.mock(PeerLinks.PeerLinks)({}),
  Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
  Layer.mock(PeerThreadRelay.PeerThreadRelay)({}),
  Layer.mock(PeerClientPairing.PeerClientPairing)({}),
  Layer.mock(ThreadHandoff.ThreadHandoff)({}),
  Layer.mock(PortScanner.PortDiscovery)({ trackAgent: () => () => undefined }),
  Layer.mock(PreviewManager.PreviewManager)({}),
  Layer.mock(ProcessDiagnostics.ProcessDiagnostics)({}),
  Layer.mock(ProcessResourceMonitor.ProcessResourceMonitor)({}),
  Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
  Layer.mock(ProjectService.ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
  Layer.mock(ProjectStore.ProjectStoreV2)({}),
  Layer.mock(ProviderAuthService.ProviderAuthService)({}),
  Layer.mock(ProviderInstallation.ProviderInstallation)({}),
  Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
    getCatalogSource: () => undefined,
  }),
  Layer.mock(ProviderLatestVersions.ProviderLatestVersions)({}),
  Layer.mock(ProviderMaintenanceRunner.ProviderMaintenanceRunner)({}),
  Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
  Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService.PullRequestService)({}),
  Layer.mock(IssueService.IssueService)({}),
  Layer.mock(ThreadIssueService.ThreadIssueService)({}),
  Layer.mock(IssueTrackerConnections.IssueTrackerConnections)({}),
  Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
  Layer.mock(RelayClient.RelayClient)({}),
  Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
  Layer.mock(ResourceTelemetry.ResourceTelemetry)({}),
  Layer.mock(ReviewService.ReviewService)({}),
  Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
  Workflows.layerDisabled,
  Layer.mock(WorkflowRuntime.WorkflowDefinitions)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(FeedbackStore.FeedbackStore)({}),
  Layer.mock(SecretResolver.SecretResolver)({}),
  Layer.mock(GuestShareService.GuestShareService)({}),
  Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({}),
  Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
  Layer.mock(ServerSelfUpdate.ServerSelfUpdate)({}),
  Layer.mock(NpmRelease.NpmRelease)({}),
  Layer.mock(SessionStore.SessionStore)({
    cookieName: "config-test",
    legacyCookieName: undefined,
    ...mockSessionInvalidation(),
  }),
  Layer.mock(SourceControlDiscovery.SourceControlDiscovery)({}),
  Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
  Layer.mock(SourceControlSignIn.SourceControlSignIn)({}),
  Layer.mock(StorageCleanup.StorageCleanup)({}),
  Layer.mock(DatabaseStorage.DatabaseStorage)({}),
  Layer.mock(TerminalManager.TerminalManager)({}),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
  Layer.mock(ThreadManagement.ThreadManagementService)({}),
  Layer.mock(ThreadSearch.ThreadSearch)({}),
  Layer.mock(UsageService.UsageService)({}),
  Layer.mock(VcsProvisioningService.VcsProvisioningService)({}),
  Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
  Layer.mock(WorkspaceEntries.WorkspaceEntries)({}),
  Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
  Layer.mock(TaskFolders.TaskFolders)({}),
  Layer.mock(ThreadWorktreeRestore)({}),
  Layer.mock(LayoutCommandApprovalWrites.LayoutCommandApprovalWrites)({}),
  Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({}),
  Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({}),
  FeatureFlags.layerTest(),
);

const layerConfigSources = Layer.mergeAll(
  Keybindings.layer,
  AssetSigner.layer.pipe(Layer.provide(ServerSecretStore.layer)),
  WorkspacePreviewRevisions.layer,
  ServerSettings.layer.pipe(
    Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
  ),
).pipe(
  Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
  Layer.provideMerge(
    Layer.fresh(
      ServerConfigModule.layerTest(process.cwd(), { prefix: "t3-history-mirror-ws-test-" }),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const SELF = EnvironmentId.make("synthetic-ws-mirror-self");
const SOURCE = EnvironmentId.make("synthetic-ws-mirror-source");
const MIRROR = EnvironmentId.make("synthetic-ws-mirror-peer");

const memorySecrets = () => {
  const store = new Map<string, Uint8Array>();
  return ServerSecretStore.ServerSecretStore.of({
    get: (name) => Effect.sync(() => Option.fromNullishOr(store.get(name))),
    set: (name, value) => Effect.sync(() => void store.set(name, new Uint8Array(value))),
    create: (name, value) => Effect.sync(() => void store.set(name, new Uint8Array(value))),
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => {
        const existing = store.get(name);
        if (existing !== undefined) return existing;
        const created = crypto.getRandomValues(new Uint8Array(bytes));
        store.set(name, created);
        return created;
      }),
    remove: (name) => Effect.sync(() => void store.delete(name)),
  });
};

const layerWsServices = Layer.mergeAll(
  layerUnusedWsServices,
  Layer.mock(ServerBrowser.ServerBrowser)({ profileReporter: Effect.succeed(() => Effect.void) }),
  Layer.mock(EnvironmentAuth.EnvironmentAuth)({
    authenticateWebSocketUpgrade: () =>
      Effect.succeed({
        sessionId: AuthSessionId.make("history-mirror-ws-test"),
        subject: "one-time-token",
        method: "bearer-access-token",
        scopes: [AuthAccessReadScope, AuthAccessWriteScope, AuthOrchestrationReadScope],
      }),
  }),
  Layer.mock(SessionStore.SessionStore)({
    cookieName: "history-mirror-ws-test",
    legacyCookieName: undefined,
    recordClientConnection: () => Effect.void,
    markConnected: () => Effect.void,
    markDisconnected: () => Effect.void,
    ...mockSessionInvalidation(),
  }),
  Layer.mock(AnalyticsService.AnalyticsService)({
    recordOwners: () => Effect.void,
    record: () => Effect.succeed(true),
  }),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: process.cwd() }),
  Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
  Layer.mock(ProviderRegistry.ProviderRegistry)({}),
  Layer.mock(UsageLimitSources.UsageLimitSources)({}),
  Layer.mock(ExternalLauncher.ExternalLauncher)({}),
  Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
  Layer.mock(DirectEndpoints.DirectEndpoints)({}),
  Layer.mock(ServerEnvironment.ServerEnvironment)({}),
  Layer.mock(VcsProcess.VcsProcess)({
    run: (input) =>
      Effect.fail(
        new VcsProcessSpawnError({
          operation: input.operation,
          command: input.command,
          cwd: input.cwd,
          cause: "No VCS commands in the history mirror WebSocket fixture",
        }),
      ),
  }),
  ProviderInstallationGate.layer,
  FetchHttpClient.layer,
  // Upstream /ws reports MCP startup through the provider session registry.
  McpProviderSessions.layer,
);

/** The mirror and its workers, on the server's database, as HistoryMirrorRegistration builds them. */
const layerHistoryMirror = HistoryMirrorRegistration.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.sync(ServerSecretStore.ServerSecretStore, memorySecrets),
      Layer.mock(ServerEnvironment.ServerEnvironment)({ getEnvironmentId: Effect.succeed(SELF) }),
      // No source is linked here, so a sync attempt ends by purging the absent replica.
      Layer.mock(PeerLinks.PeerLinks)({ get: () => Effect.succeedNone }),
    ),
  ),
);

/** Serves /ws with server.ts's composition: the mirror reaches the route layer, not the server. */
const connect = (options: { readonly mirror: boolean }) =>
  Effect.gen(function* () {
    const routes = options.mirror ? Ws.layer.pipe(Layer.provide(layerHistoryMirror)) : Ws.layer;
    const context = yield* Layer.build(
      HttpRouter.serve(routes, { disableListenLog: true }).pipe(
        Layer.provideMerge(
          NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
        ),
        Layer.provide(layerWsServices),
        Layer.provide(layerConfigSources),
      ),
    );
    const server = Context.get(context, HttpServer.HttpServer);
    const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
    const url = `${origin}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`;
    const protocol = yield* Layer.build(
      Layer.effect(
        RpcClient.Protocol,
        RpcClient.makeProtocolSocket({ retryTransientErrors: false }),
      ).pipe(
        Layer.provide(
          Layer.merge(
            Socket.layerWebSocket(url).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor)),
            RpcSerialization.layerJson,
          ),
        ),
      ),
    );
    return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provide(protocol));
  });

const isHistoryMirrorError = Schema.is(HistoryMirrorError);
const failureReason = (exit: Exit.Exit<unknown, unknown>) => {
  const error = Exit.isFailure(exit) ? Option.getOrUndefined(Exit.findErrorOption(exit)) : exit;
  return isHistoryMirrorError(error) ? error.reason : error;
};

describe("history mirror over /ws", () => {
  it.live("reaches the server's mirror for every mirror RPC", () =>
    Effect.gen(function* () {
      const client = yield* connect({ mirror: true });

      assert.deepStrictEqual(yield* client["jones.historyMirror.listSubscriptions"]({}), {
        subscriptions: [],
      });
      const subscription = yield* client["jones.historyMirror.setSubscription"]({
        sourceEnvironmentId: SOURCE,
        enabled: true,
      });
      assert.strictEqual(subscription.sourceEnvironmentId, SOURCE);
      assert.isTrue(subscription.enabled);
      const synced = yield* client["jones.historyMirror.syncNow"]({ sourceEnvironmentId: SOURCE });
      assert.strictEqual(synced.sourceEnvironmentId, SOURCE);
      // Only the mirror's own sync burst records an attempt.
      assert.isNotNull(synced.lastAttemptAt);
      const listed = yield* client["jones.historyMirror.listSubscriptions"]({});
      assert.deepStrictEqual(
        listed.subscriptions.map((row) => row.sourceEnvironmentId),
        [SOURCE],
      );

      assert.deepStrictEqual(yield* client["jones.historyMirror.listRoutes"]({}), { routes: [] });
      const { route } = yield* client["jones.historyMirror.setRoute"]({
        sourceEnvironmentId: SOURCE,
        mirrorEnvironmentId: MIRROR,
      });
      assert.strictEqual(route?.mirrorEnvironmentId, MIRROR);
      const routes = yield* client["jones.historyMirror.listRoutes"]({});
      assert.deepStrictEqual(
        routes.routes.map((row) => [row.sourceEnvironmentId, row.mirrorEnvironmentId]),
        [[SOURCE, MIRROR]],
      );

      const purge = yield* client["jones.historyMirror.purgeMirror"]({
        sourceEnvironmentId: SOURCE,
      });
      assert.isBoolean(purge.purged);
      assert.deepStrictEqual(yield* client["jones.historyMirror.listGrants"]({}), { grants: [] });
    }).pipe(Effect.scoped),
  );

  it.live("answers unavailable for mirror RPCs when a reduced server has no mirror", () =>
    Effect.gen(function* () {
      const client = yield* connect({ mirror: false });

      // Grants live in SQL alone and keep working.
      assert.deepStrictEqual(yield* client["jones.historyMirror.listGrants"]({}), { grants: [] });
      const exits: ReadonlyArray<Exit.Exit<unknown, unknown>> = [
        yield* Effect.exit(client["jones.historyMirror.listSubscriptions"]({})),
        yield* Effect.exit(
          client["jones.historyMirror.setSubscription"]({
            sourceEnvironmentId: SOURCE,
            enabled: true,
          }),
        ),
        yield* Effect.exit(client["jones.historyMirror.syncNow"]({ sourceEnvironmentId: SOURCE })),
        yield* Effect.exit(
          client["jones.historyMirror.purgeMirror"]({ sourceEnvironmentId: SOURCE }),
        ),
        yield* Effect.exit(client["jones.historyMirror.listRoutes"]({})),
        yield* Effect.exit(
          client["jones.historyMirror.setRoute"]({
            sourceEnvironmentId: SOURCE,
            mirrorEnvironmentId: MIRROR,
          }),
        ),
      ];
      assert.deepStrictEqual(exits.map(failureReason), Array(exits.length).fill("unavailable"));
    }).pipe(Effect.scoped),
  );
});
