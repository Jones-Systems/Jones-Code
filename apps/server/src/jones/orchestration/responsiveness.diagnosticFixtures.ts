import * as VersionServices from "./responsiveness.versionServices.diagnostic.ts";
// @effect-diagnostics nodeBuiltinImport:off -- Opt-in qualification owns disk scratch, native clocks and loopback sockets.
import * as NodeConsole from "node:console";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeHttp from "node:http";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";
import { HttpClient } from "effect/http";
import * as NativeStoreAuthority from "../../environment/NativeStoreAuthority.ts";
import * as PreviewAutomationBroker from "../../mcp/PreviewAutomationBroker.ts";
import * as ServerBrowser from "../../preview/ServerBrowser.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Option from "effect/Option";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as PullRequestProvider from "@t3tools/source-control-core/server/PullRequestProvider";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import { assert } from "@effect/vitest";
import {
  AuthStandardClientScopes,
  CommandId,
  EnvironmentId,
  SourceControlProviderKind,
  type ServerProvider,
  EnvironmentHttpApi,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ProviderThreadId,
  ProviderTurnId,
  TurnItemId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadDetailSnapshot,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ShellSnapshot,
  ThreadId,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";

import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as DirectEndpoints from "../../environment/DirectEndpoints.ts";
import * as RemoteOpenTargets from "../../environment/RemoteOpenTargets.ts";
import * as ExternalLauncher from "../../process/externalLauncher.ts";
import * as UsageLimitSources from "../../usage/UsageLimitSources.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ApplicationEvents from "../../persistence/OrchestrationEventStore.ts";
import * as Harness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as Registry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as CommandReceipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as OrchestrationHttp from "../../orchestration-v2/http.ts";
import * as ProjectEnrichment from "../../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as GitDriver from "../../vcs/GitVcsDriver.ts";
import { makeGitVcsDriverCore } from "../../vcs/GitVcsDriverCore.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as WorkMode from "../workMode/WorkMode.ts";
import * as ShellMaterialization from "./shellMaterialization.ts";
import * as ServerHttp from "../../http.ts";
import * as Ws from "../../ws.ts";
import {
  measureHttpGet,
  openMeasuredWsClient,
} from "../../../integration/NetworkTransferMeasurement.integration.ts";
import {
  measure,
  queryEvidence,
  withNativeWatchdog,
  type Measurement,
} from "./shellCost.testFixtures.ts";

import * as ProcessRunner from "../../processRunner.ts";
import * as NodePtyAdapter from "../../terminal/NodePtyAdapter.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as WorktreeSetupTracker from "../../project/WorktreeSetupTracker.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as GitManager from "../../git/GitManager.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../../vcs/VcsProjectConfig.ts";
import * as ThreadPullRequests from "../../orchestration-v2/ThreadPullRequestService.ts";
import * as ThreadSettlement from "../../orchestration-v2/ThreadSettlementService.ts";
import * as StorageCleanup from "../../storageCleanup.ts";
import * as VcsStatusBroadcaster from "../../vcs/VcsStatusBroadcaster.ts";
import * as ServerActivation from "../../serverActivation.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import * as PullRequestProviderRegistry from "../../pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "../../pullRequest/PullRequestReadCache.ts";
import * as PullRequestFilesViewed from "../../persistence/PullRequestFilesViewed.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as LegacyV1ThreadImporter from "../../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as CheckpointDiffQuery from "../../checkpointing/CheckpointDiffQuery.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../../auth/http.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerRuntimeStartup from "../../serverRuntimeStartup.ts";
import * as ProjectHttp from "../../project/http.ts";
import * as PullRequestHttp from "../../pullRequest/http.ts";
import * as Keybindings from "../../keybindings.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import * as CommandOutputHub from "../../orchestration-v2/CommandOutputHub.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as QueueCompatibility from "../../orchestration-v2/QueueCompatibility.ts";
import * as SettlementOrigins from "../../jones/settlementOrigins/SettlementOrigins.ts";
import * as TokenAccountingService from "../../tokenAccounting/TokenAccountingService.ts";
import * as TraceDiagnostics from "../../diagnostics/TraceDiagnostics.ts";
import * as ProjectFaviconResolver from "../../project/ProjectFaviconResolver.ts";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as AgentSessionImporter from "../../project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "../../project/AgentSessionScanner.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";
import * as AntigravityInstallation from "../../provider/AntigravityInstallation.ts";
import * as CodexInstallation from "../../provider/CodexInstallation.ts";
import * as DeviceService from "../../device/DeviceService.ts";
import * as EnvironmentTheme from "../../environmentTheme.ts";
import * as HostResources from "../../resourceTelemetry/HostResources.ts";
import * as McpAppRequests from "../../mcpApps/McpAppRequests.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import * as OtlpEndpointCheck from "../../observability/OtlpEndpointCheck.ts";
import * as PairingGrantStore from "../../auth/PairingGrantStore.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as PreviewManager from "../../preview/Manager.ts";
import * as ProcessDiagnostics from "../../diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "../../diagnostics/ProcessResourceMonitor.ts";
import * as ProviderAuthService from "../../provider/ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderMaintenanceRunner from "../../provider/providerMaintenanceRunner.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as PullRequestReviewGuideService from "../../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestSyncReactor from "../../orchestration-v2/PullRequestSyncReactor.ts";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as ResourceTelemetry from "../../resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "../../review/ReviewService.ts";
import * as ScheduledTasks from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as ServerLifecycleEvents from "../../serverLifecycleEvents.ts";
import * as ServerSelfUpdate from "../../cloud/selfUpdate.ts";
import * as SourceControlDiscovery from "../../sourceControl/SourceControlDiscovery.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as DatabaseStorage from "../../persistence/DatabaseStorage.ts";
import * as UsageService from "../../usage/UsageService.ts";
import * as VcsProvisioningService from "../../vcs/VcsProvisioningService.ts";
import * as WorkspaceEntries from "../../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../../workspace/WorkspaceFileSystem.ts";
import { descriptorOf } from "../../peer/PeerLinks.testkit.ts";

// Trace attributes and captured synthetic rows have heterogeneous native shapes.
// Preserve them through the unknown-value JSON codec rather than a wire schema
// that could strip the diagnostic attributes needed for BASE/CANDIDATE evidence.
const encodeEvidenceJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const encodeReceiptJson = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      diagnostic: Schema.Literal("responsiveness-v1-receipt"),
      evidencePath: Schema.String,
      cleanup: Schema.Boolean,
      retained: Schema.Boolean,
    }),
  ),
);
const encodeBrowserInputJson = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      syntheticFixture: Schema.Literal("responsiveness-v1"),
      fixtureId: Schema.String,
      environmentId: EnvironmentId,
      visibleProbes: Schema.Array(Schema.Struct({ name: Schema.String, selector: Schema.String })),
    }),
  ),
);
const encodeBrowserReadyJson = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      diagnostic: Schema.Literal("responsiveness-browser-ready"),
      fixtureId: Schema.String,
      url: Schema.String,
      api: Schema.String,
      finish: Schema.String,
      readback: Schema.String,
      lifetimeMilliseconds: Schema.Number,
    }),
  ),
);

const layerUnusedFixtureServices = Layer.mergeAll(
  Layer.mock(ShellMaterialization.ShellMaterialization)({}),
  Layer.mock(PeerLinks.PeerLinks)({}),
  Layer.mock(QueueCompatibility.QueueCompatibility)({}),
  Layer.mock(SettlementOrigins.SettlementOrigins)({}),
  Layer.mock(TokenAccountingService.TokenAccountingService)({ isAvailable: Effect.succeed(false) }),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.mock(WorkspacePaths.WorkspacePaths)({}),
  Layer.mock(TraceDiagnostics.TraceDiagnostics)({}),
  Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
  Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
  Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({}),
  Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({}),
  Layer.mock(AgentSessionImporter.AgentSessionImporter)({}),
  Layer.mock(AgentSessionScanner.AgentSessionScanner)({}),
  Layer.mock(AnalyticsService.AnalyticsService)({}),
  Layer.mock(AntigravityInstallation.AntigravityInstallation)({ managedDirectory: "/unused" }),
  Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
  Layer.mock(CheckpointDiffQuery.CheckpointDiffQuery)({}),
  Layer.mock(CommandOutputHub.CommandOutputHub)({}),
  Layer.mock(CodexInstallation.CodexInstallation)({ managedDirectory: "/unused" }),
  Layer.mock(DeviceService.DeviceService)({}),
  Layer.mock(EnvironmentTheme.EnvironmentThemeService)({}),
  Layer.mock(GitWorkflow.GitWorkflowService)({}),
  Layer.mock(HostResources.HostResources)({}),
  Layer.mock(McpAppRequests.McpAppRequests)({}),
  Layer.mock(ModelManifest.ModelManifest)({}),
  Layer.mock(ApplicationEvents.OrchestrationEventStore)({}),
  Layer.mock(Orchestrator.OrchestratorV2)({}),
  Layer.mock(OtlpEndpointCheck.OtlpEndpointCheck)({}),
  Layer.mock(PairingGrantStore.PairingGrantStore)({}),
  Layer.mock(PortScanner.PortDiscovery)({}),
  Layer.mock(PreviewManager.PreviewManager)({}),
  Layer.mock(ProcessDiagnostics.ProcessDiagnostics)({}),
  Layer.mock(ProcessResourceMonitor.ProcessResourceMonitor)({}),
  Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
  Layer.mock(ProjectService.ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
  Layer.mock(ProjectStore.ProjectStoreV2)({}),
  Layer.mock(ProviderAuthService.ProviderAuthService)({}),
  Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
  Layer.mock(ProviderLatestVersions.ProviderLatestVersions)({}),
  Layer.mock(ProviderMaintenanceRunner.ProviderMaintenanceRunner)({}),
  Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
  Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService.PullRequestService)({}),
  Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
  Layer.mock(RelayClient.RelayClient)({}),
  Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
  Layer.mock(ResourceTelemetry.ResourceTelemetry)({}),
  Layer.mock(ReviewService.ReviewService)({}),
  Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({}),
  Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
  Layer.mock(ServerSelfUpdate.ServerSelfUpdate)({}),
  Layer.mock(SessionStore.SessionStore)({ cookieName: "config-test", legacyCookieName: undefined }),
  Layer.mock(SourceControlDiscovery.SourceControlDiscovery)({}),
  Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
  Layer.mock(StorageCleanup.StorageCleanup)({}),
  Layer.mock(DatabaseStorage.DatabaseStorage)({}),
  Layer.mock(TerminalManager.TerminalManager)({}),
  Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
  Layer.mock(ThreadManagement.ThreadManagementService)({}),
  Layer.mock(ThreadSearch.ThreadSearch)({}),
  Layer.mock(UsageService.UsageService)({}),
  Layer.mock(VcsProvisioningService.VcsProvisioningService)({}),
  Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
  Layer.mock(WorkspaceEntries.WorkspaceEntries)({}),
  Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({}),
  Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({}),
);

const instanceId = ProviderInstanceId.make("responsiveness-synthetic-only");
const driver = ProviderDriverKind.make("codex");
const selection = { instanceId, model: "SYNTHETIC-responsiveness" };
const projectId = ProjectId.make("responsiveness:project");
const targetId = ThreadId.make("responsiveness:foreground");
const fixtureSetupScript = {
  id: "setup",
  name: "Synthetic setup",
  command: "printf 'SYNTHETIC setup complete\\n'",
  icon: "play" as const,
  runOnWorktreeCreate: true,
};
const seededAt = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
const iso = DateTime.formatIso(seededAt);
const bounded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  withNativeWatchdog(effect, "45 seconds", () => new Error("Qualification milestone not reached"));

function inside(root: string, value: string) {
  const relative = NodePath.relative(root, value);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${NodePath.sep}`) &&
    !NodePath.isAbsolute(relative)
  );
}
function required(name: string) {
  const value = process.env[`JONES_RESPONSIVENESS_${name}`];
  if (!value?.trim()) throw new Error(`JONES_RESPONSIVENESS_${name} is required`);
  return value;
}
function choice<T extends string>(name: string, values: readonly T[]): T {
  const value = required(name);
  const selected = values.find((candidate) => candidate === value);
  if (selected === undefined) throw new Error(`Invalid JONES_RESPONSIVENESS_${name}`);
  return selected;
}

// ROOT owns the serial first-use/warmup/three alternating-pair schedule. This
// module never chooses a baseline patch, dependency tree or candidate policy.
function comparison() {
  const phase = choice("PHASE", ["first-use", "warmup", "paired"] as const);
  const pair = phase === "paired" ? Number(required("PAIR")) : null;
  if (pair !== null && (!Number.isInteger(pair) || pair < 1 || pair > 3))
    throw new Error("PAIR must be 1..3");
  const revision = required("REVISION");
  const harnessSha256 = required("HARNESS_SHA256");
  if (!/^[a-f0-9]{40}$/.test(revision) || !/^[a-f0-9]{64}$/.test(harnessSha256))
    throw new Error("Exact revision and harness digest required");
  return {
    phase,
    pair,
    side: choice("SIDE", ["BASE", "CANDIDATE"] as const),
    revision,
    harnessSha256,
    instrumentationManifest: required("INSTRUMENTATION_MANIFEST"),
    dependencyVersions: required("DEPENDENCY_VERSIONS"),
    baseRevision: "bc52e747414e152a00a92d4532c66b9a77d39051",
  };
}

class DiagnosticLane extends Context.Reference<string>("jones/diagnostic/responsiveness/lane", {
  defaultValue: () => "fixture",
}) {}

type Stamp = { name: string; at: number; data?: Record<string, unknown> };
type Span = { name: string; start: number; end: number; attributes: Record<string, unknown> };
type ProcessObservation = {
  lane: string;
  spanId: string;
  traceId: string;
  pid: number;
  cwd: string;
  operation: string;
  spawn: number;
  exit: number | null;
  exitCode: number | null;
};
class Evidence {
  overflow = false;
  readonly stamps: Stamp[] = [];
  readonly spans: Span[] = [];
  readonly processes: ProcessObservation[] = [];
  readonly measurements: Measurement[] = [];
  readonly signals = new Map<string, Deferred.Deferred<void>>();
  readonly loopSamples: Array<{ scheduled: number; observed: number; delay: number }> = [];
  readonly gaps = [
    "Synthetic provider has no captureRuntimeStop: current captured-stop RPC must report unavailable; root must exercise the ordinary interrupt fallback in the browser journey.",
    "Missing-worktree provider recovery is unexercised; ReplayHarness keeps its existing recovery Git/project substitutes.",
    "SQLite lock_wait_ms measures application admission, not SQLite busy time or reader startup; driver row-copy costs are unavailable.",
    "Native provider startup, native desktop/mobile behavior and external network conditions are unmeasured.",
  ];
  mark(name: string, data?: Record<string, unknown>) {
    if (this.stamps.length >= 100_000) {
      this.overflow = true;
      return;
    }
    this.stamps.push({ name, at: performance.now(), ...(data === undefined ? {} : { data }) });
  }
  readonly tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const start = performance.now();
      const end = span.end.bind(span);
      span.end = (time, exit) => {
        end(time, exit);
        if (this.spans.length >= 100_000) {
          this.overflow = true;
          return;
        }
        this.spans.push({
          name: span.name,
          start,
          end: performance.now(),
          attributes: {
            ...Object.fromEntries(span.attributes),
            spanId: span.spanId,
            traceId: span.traceId,
            parentSpanId: Option.isSome(span.parent) ? span.parent.value.spanId : null,
          },
        });
      };
      return span;
    },
  });
}

// A proxy here means unsupported fixture capabilities fail closed. It is never
// used for process handles, SQL, worker execution or transport observations.
function fixtureOnly<T extends object>(
  methods: Partial<T>,
  absent: readonly PropertyKey[] = [],
): T {
  return new Proxy(methods, {
    get(target, property) {
      if (absent.includes(property)) return undefined;
      if (!(property in target))
        throw new Error(`Unsupported synthetic fixture capability: ${String(property)}`);
      return Reflect.get(target, property);
    },
  }) as T;
}

function syntheticAdapter(
  directory: string,
  evidence: Evidence,
): ProviderAdapter.ProviderAdapterV2["Service"] {
  return {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: Effect.fn("responsiveness.synthetic.openSession")(function* (input) {
      if (
        input.modelSelection.instanceId !== instanceId ||
        input.modelSelection.model !== selection.model ||
        !inside(directory, input.runtimePolicy.cwd ?? "")
      )
        return yield* Effect.die("Synthetic provider isolation guard refused session");
      evidence.mark("synthetic-provider.open", { threadId: input.threadId });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* Effect.addFinalizer(() => Queue.shutdown(events));
      const now = yield* DateTime.now;
      const providerSession = {
        id: input.providerSessionId,
        driver,
        providerInstanceId: instanceId,
        status: "ready" as const,
        cwd: input.runtimePolicy.cwd!,
        model: selection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      let active: {
        input: ProviderAdapter.ProviderAdapterV2TurnInput;
        id: ProviderTurnId;
      } | null = null;
      const terminal = Effect.fn("responsiveness.synthetic.terminal")(function* (
        status: "completed" | "interrupted",
      ) {
        if (active === null) return;
        const current = active;
        active = null;
        const at = yield* DateTime.now;
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: {
            id: current.id,
            providerThreadId: current.input.providerThread.id,
            nodeId: current.input.rootNodeId,
            runAttemptId: current.input.attemptId,
            nativeTurnRef: { driver, nativeId: `SYNTHETIC:${current.id}`, strength: "strong" },
            ordinal: current.input.providerTurnOrdinal,
            status,
            startedAt: at,
            completedAt: at,
            tokenUsage: {
              usedTokens: 2,
              inputTokens: 1,
              outputTokens: 1,
              updatedAt: DateTime.formatIso(at),
            },
          },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: current.input.providerThread.id,
          providerTurnId: current.id,
          runOrdinal: current.input.runOrdinal,
          status,
          failure: null,
          threadDisposition: "reusable",
        });
      });
      return {
        instanceId,
        driver,
        providerSessionId: input.providerSessionId,
        providerSession,
        events: Stream.fromQueue(events),
        ensureThread: Effect.fn("responsiveness.synthetic.ensureThread")(function* (request) {
          const at = yield* DateTime.now;
          return {
            id: ProviderThreadId.make(`responsiveness:provider:${request.threadId}`),
            driver,
            providerInstanceId: instanceId,
            providerSessionId: input.providerSessionId,
            appThreadId: request.threadId,
            ownerNodeId: null,
            nativeThreadRef: {
              driver,
              nativeId: `SYNTHETIC:${request.threadId}`,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: at,
            updatedAt: at,
          } satisfies OrchestrationV2ProviderThread;
        }),
        resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
        startTurn: Effect.fn("responsiveness.synthetic.startTurn")(function* (request) {
          evidence.mark("synthetic-provider.invoke", {
            threadId: request.threadId,
            runId: request.runId,
            attemptId: request.attemptId,
          });
          if (!inside(directory, request.runtimePolicy.cwd ?? ""))
            return yield* Effect.die("Synthetic turn cwd escaped fixture");
          const at = yield* DateTime.now;
          active = {
            input: request,
            id: ProviderTurnId.make(`responsiveness:turn:${request.attemptId}`),
          };
          yield* Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: {
              id: active.id,
              providerThreadId: request.providerThread.id,
              nodeId: request.rootNodeId,
              runAttemptId: request.attemptId,
              nativeTurnRef: { driver, nativeId: `SYNTHETIC:${active.id}`, strength: "strong" },
              ordinal: request.providerTurnOrdinal,
              status: "running",
              startedAt: at,
              completedAt: null,
            },
          });
          evidence.mark("synthetic-provider.first-output", {
            threadId: request.threadId,
            runId: request.runId,
          });
          yield* Queue.offer(events, {
            type: "turn_item.updated",
            driver,
            turnItem: {
              id: TurnItemId.make(`responsiveness:output:${request.attemptId}`),
              threadId: request.threadId,
              runId: request.runId,
              nodeId: request.rootNodeId,
              providerThreadId: request.providerThread.id,
              providerTurnId: active.id,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "completed",
              title: null,
              startedAt: at,
              completedAt: at,
              updatedAt: at,
              type: "assistant_message",
              messageId: MessageId.make(`responsiveness:reply:${request.attemptId}`),
              text: "SYNTHETIC qualification output",
              streaming: false,
            },
          });
          yield* Deferred.succeed(
            evidence.signals.get(`output:${request.threadId}`) ?? Deferred.makeUnsafe<void>(),
            undefined,
          );
          if (!request.message.text.includes("SYNTHETIC-HOLD")) yield* terminal("completed");
        }),
        interruptTurn: () => terminal("interrupted"),
        steerTurn: () => Effect.die("Synthetic qualification does not implement steering"),
        respondToRuntimeRequest: () =>
          Effect.die("Synthetic qualification does not implement prompts"),
        readThreadSnapshot: () => Effect.die("Synthetic qualification has no native history"),
        rollbackThread: () => Effect.die("Synthetic qualification has no native rollback"),
        forkThread: () => Effect.die("Synthetic qualification has no native fork"),
      } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
    }),
  };
}

const makeObservedPlatform = Effect.fn("responsiveness.makeObservedPlatform")(function* (
  directory: string,
  evidence: Evidence,
) {
  const real = yield* ChildProcessSpawner.ChildProcessSpawner;
  const captured = new Map<number, ChildProcessSpawner.ChildProcessHandle>();
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (!ChildProcess.isStandardCommand(command) || command.command !== "git")
        return yield* Effect.die("Diagnostic permits only Git in its own disposable root");
      // The production VCS layer supplies -C and starts from process.cwd().
      // Keep that explicit Git target while placing the real child inside the fixture.
      const gitTarget = command.args[0] === "-C" ? command.args[1] : undefined;
      const cwd =
        gitTarget !== undefined && inside(directory, gitTarget) ? gitTarget : command.options.cwd;
      if (cwd === undefined || !inside(directory, cwd))
        return yield* Effect.die("Diagnostic permits only Git in its own disposable root");
      // Local bare remotes only; refuse remote transports, helpers, hooks and
      // config overrides. Commands are constructed below, never owner-provided.
      if (
        command.options.shell ||
        command.args.some((argument) => /(?:https?:|ssh:|git:|ext:|@[^/]+:)/i.test(argument))
      )
        return yield* Effect.die("External Git transport refused");
      if (
        command.args.some(
          (argument) => NodePath.isAbsolute(argument) && !inside(directory, argument),
        )
      )
        return yield* Effect.die("Git argument escaped disposable fixture");
      const localEnvironment: NodeJS.ProcessEnv = {};
      for (const [key, value] of Object.entries(command.options.env ?? {})) {
        if (value === undefined) continue;
        if (
          [
            "GIT_INDEX_FILE",
            "GIT_OBJECT_DIRECTORY",
            "GIT_COMMON_DIR",
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_TRACE",
            "GIT_TRACE2",
            "GIT_TRACE2_EVENT",
            "GIT_TRACE2_PERF",
          ].includes(key)
        ) {
          if (["0", "1", "2"].includes(value) && key.startsWith("GIT_TRACE"))
            localEnvironment[key] = value;
          else if (NodePath.isAbsolute(value) && inside(directory, value))
            localEnvironment[key] = value;
          else return yield* Effect.die(`Fixture-local Git environment guard refused ${key}`);
        } else if (
          [
            "GIT_OPTIONAL_LOCKS",
            "GIT_PROGRESS_DELAY",
            "GIT_LITERAL_PATHSPECS",
            "GIT_NO_REPLACE_OBJECTS",
            "GIT_CONFIG_NOSYSTEM",
          ].includes(key) &&
          /^[0-9]+$/.test(value)
        ) {
          localEnvironment[key] = value;
        }
      }
      const configCount = Number(command.options.env?.GIT_CONFIG_COUNT ?? 0);
      if (!Number.isInteger(configCount) || configCount < 0 || configCount > 8)
        return yield* Effect.die("Invalid fixture Git config count");
      for (let index = 0; index < configCount; index++) {
        const key = command.options.env?.[`GIT_CONFIG_KEY_${index}`];
        const value = command.options.env?.[`GIT_CONFIG_VALUE_${index}`];
        if (
          !key ||
          !value ||
          !(
            (key === "safe.bareRepository" && value === "explicit") ||
            (key === "init.defaultBranch" && value === "main") ||
            ([
              "core.autocrlf",
              "core.filemode",
              "core.longpaths",
              "tag.gpgsign",
              "core.fsmonitor",
              "core.untrackedCache",
              "core.quotePath",
              "gc.auto",
              "maintenance.auto",
              "commit.gpgsign",
            ].includes(key) &&
              /^(?:true|false|0|1)$/.test(value))
          )
        )
          return yield* Effect.die("Unapproved per-command Git configuration");
        localEnvironment[`GIT_CONFIG_KEY_${index}`] = key;
        localEnvironment[`GIT_CONFIG_VALUE_${index}`] = value;
      }
      if (configCount > 0) localEnvironment.GIT_CONFIG_COUNT = String(configCount);
      // A missing trace is a qualification defect, detected before spawning so
      // every captured real PID has a span/trace correlation and a scoped owner.
      const span = yield* Effect.currentSpan.pipe(Effect.orDie);
      evidence.mark("git.spawn.request", {
        cwd,
        spawnCwdNormalized: cwd !== command.options.cwd,
        args: command.args,
      });
      const handle = yield* real.spawn(
        ChildProcess.make(command.command, command.args, {
          ...command.options,
          cwd,
          extendEnv: false,
          env: {
            ...localEnvironment,
            HOME: NodePath.join(directory, "home"),
            XDG_CONFIG_HOME: NodePath.join(directory, "home", ".config"),
            PATH: process.env.PATH,
            LANG: "C",
            LC_ALL: "C",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_TEMPLATE_DIR: NodePath.join(directory, "empty-template"),
            GIT_TERMINAL_PROMPT: "0",
            GIT_ALLOW_PROTOCOL: "file",
            GIT_CEILING_DIRECTORIES: directory,
            GIT_DISCOVERY_ACROSS_FILESYSTEM: "0",
            GIT_AUTHOR_NAME: "Synthetic qualification",
            GIT_AUTHOR_EMAIL: "qualification@example.invalid",
            GIT_COMMITTER_NAME: "Synthetic qualification",
            GIT_COMMITTER_EMAIL: "qualification@example.invalid",
            GIT_AUTHOR_DATE: iso,
            GIT_COMMITTER_DATE: iso,
          },
        }),
      );
      const observation: ProcessObservation = {
        lane: yield* DiagnosticLane,
        spanId: span.spanId,
        traceId: span.traceId,
        pid: Number(handle.pid),
        cwd,
        operation: command.args[0] ?? "git",
        spawn: performance.now(),
        exit: null,
        exitCode: null,
      };
      captured.set(observation.pid, handle);
      evidence.processes.push(observation);
      const exitCode = yield* Effect.cached(
        handle.exitCode.pipe(
          Effect.tap((code) =>
            Effect.sync(() => {
              observation.exit = performance.now();
              observation.exitCode = Number(code);
              captured.delete(observation.pid);
            }),
          ),
        ),
      );
      yield* exitCode.pipe(Effect.forkScoped);
      return ChildProcessSpawner.makeHandle({ ...handle, exitCode });
    }),
  );
  yield* Effect.addFinalizer(() =>
    Effect.forEach(
      [...captured.values()],
      (handle) =>
        Effect.gen(function* () {
          if (yield* handle.isRunning) yield* handle.kill();
          yield* handle.exitCode;
        }).pipe(Effect.orDie),
      { discard: true },
    ),
  );
  const platform = yield* Layer.build(NodeServices.layer);
  const home = NodePath.join(directory, "home");
  yield* Effect.tryPromise(() => NodeFSP.mkdir(home, { recursive: true }));
  return Layer.succeedContext(
    Context.mergeAll(
      platform,
      Context.make(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Context.make(HostProcess.HomeDirectory, home),
      Context.make(HostProcess.WorkingDirectory, directory),
      Context.make(HostProcess.Environment, {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: NodePath.join(home, ".config"),
        LANG: "C",
        LC_ALL: "C",
        SHELL: "/bin/bash",
      }),
    ),
  );
});

// This is the same local bare-remote construction used by GitVcsDriverCore's
// integration tests, moved beneath the caller's admitted disk directory.
const seedGit = Effect.fn("responsiveness.seedGit")(function* (
  directory: string,
  git: GitDriver.GitVcsDriver["Service"],
) {
  yield* Effect.tryPromise(() => NodeFSP.mkdir(NodePath.join(directory, "empty-template")));
  const cwd = NodePath.join(directory, "repository");
  const remote = NodePath.join(directory, "remote.git");
  yield* Effect.tryPromise(() => NodeFSP.mkdir(cwd));
  yield* Effect.tryPromise(() => NodeFSP.mkdir(remote));
  const run = (at: string, args: readonly string[]) =>
    git.execute({ cwd: at, operation: "responsiveness.fixture.git", args, timeoutMs: 10_000 });
  yield* run(cwd, ["init", "--initial-branch=main"]);
  yield* run(cwd, ["config", "user.email", "qualification@example.invalid"]);
  yield* run(cwd, ["config", "user.name", "Synthetic qualification"]);
  yield* run(cwd, ["config", "core.hooksPath", NodePath.join(directory, "no-hooks")]);
  yield* Effect.tryPromise(() =>
    NodeFSP.writeFile(NodePath.join(cwd, "fixture.txt"), "synthetic\n", { flag: "wx" }),
  );
  yield* run(cwd, ["add", "fixture.txt"]);
  yield* run(cwd, ["-c", "commit.gpgsign=false", "commit", "-m", "synthetic fixture"]);
  yield* run(remote, ["init", "--bare", "--initial-branch=main"]);
  yield* run(cwd, ["remote", "add", "origin", remote]);
  yield* run(cwd, ["push", "-u", "origin", "main"]);
  const worktrees = [];
  for (let index = 0; index < 8; index++) {
    const worktree = NodePath.join(directory, "server", "worktrees", `group-${index}`);
    yield* run(cwd, ["worktree", "add", "-b", `qualification-${index}`, worktree, "main"]);
    yield* run(cwd, ["push", "origin", `qualification-${index}`]);
    yield* run(worktree, ["branch", "--set-upstream-to", `origin/qualification-${index}`]);
    worktrees.push(worktree);
  }
  return { cwd, remote, worktrees };
});

type Fixture = {
  directory: string;
  evidence: Evidence;
  git: GitDriver.GitVcsDriver["Service"];
  repository: Effect.Success<ReturnType<typeof seedGit>>;
  config: ServerConfig.ServerConfig["Service"];
  platformLayer: typeof NodeServices.layer;
  context: Context.Context<
    | Layer.Success<ReturnType<typeof Harness.layerWithRegistryAndServices>>
    | ApplicationEvents.OrchestrationEventStore
  >;
};

// This callback is the opt-in launch seam for ROOT. It owns the complete scope;
// returning/interrupting it closes workers and sockets before exact-root cleanup.
export function withResponsivenessFixture<A, E, R>(
  use: (fixture: Fixture) => Effect.Effect<A, E, R>,
  options: { readonly workModeEnabled?: boolean } = {},
) {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      if (process.env.JONES_RESPONSIVENESS_V1 !== "1")
        return yield* Effect.die("V1 diagnostic requires explicit opt-in");
      if (process.env.T3CODE_DESKTOP_USER_DATA_DIR || process.env.T3CODE_JONES_TRIAL_DESCRIPTOR)
        return yield* Effect.die("Synthetic fixture refuses desktop/trial state overrides");
      const metadata = comparison();
      const requestedRoot = required("ROOT");
      const requestedEvidence = required("EVIDENCE_ROOT");
      if (!NodePath.isAbsolute(requestedRoot) || !NodePath.isAbsolute(requestedEvidence))
        return yield* Effect.die("Existing absolute disk and evidence roots required");
      const [root, evidenceRoot, repo, tmp] = yield* Effect.tryPromise(() =>
        Promise.all([
          NodeFSP.realpath(requestedRoot),
          NodeFSP.realpath(requestedEvidence),
          NodeFSP.realpath(NodePath.resolve(import.meta.dirname, "../../../../..")),
          NodeFSP.realpath("/tmp"),
        ]),
      );
      if (
        [root, evidenceRoot].some(
          (candidate) =>
            candidate === tmp ||
            inside(tmp, candidate) ||
            candidate === repo ||
            inside(repo, candidate) ||
            /(?:^|\/)(?:\.t3|\.codex|userdata)(?:\/|$)/.test(candidate),
        ) ||
        root === evidenceRoot ||
        inside(root, evidenceRoot)
      )
        return yield* Effect.die("Scratch/evidence isolation guard refused roots");
      const storage = yield* Effect.tryPromise(() => NodeFSP.statfs(root, { bigint: true }));
      const estimatedPeakBytes =
        (process.env.JONES_RESPONSIVENESS_LAUNCH === "1" ? 1024 : 128) * 1024 * 1024;
      const reserveBytes = 256 * 1024 * 1024;
      if (
        storage.type === 0x01021994n ||
        storage.type === 0x858458f6n ||
        storage.bavail * storage.bsize < BigInt(estimatedPeakBytes + reserveBytes)
      )
        return yield* Effect.die(
          "V1 requires its disk estimate plus 256 MiB reserve, not tmpfs/ramfs",
        );
      const evidence = new Evidence();
      const directory = yield* Effect.tryPromise(() =>
        NodeFSP.mkdtemp(NodePath.join(root, "jones-responsiveness-v1-")),
      );
      const evidencePath = NodePath.join(evidenceRoot, `${NodePath.basename(directory)}.json`);
      const scope = yield* Scope.make("sequential");
      const outcome = yield* Effect.exit(
        restore(
          Effect.gen(function* () {
            const platformLayer = yield* makeObservedPlatform(directory, evidence);
            const configContext = yield* Layer.build(
              ServerConfig.layerTest(
                NodePath.join(directory, "repository"),
                NodePath.join(directory, "server"),
              ),
            );
            const git = yield* makeGitVcsDriverCore().pipe(
              Effect.provide(Layer.merge(platformLayer, Layer.succeedContext(configContext))),
            );
            const repository = yield* seedGit(directory, git);
            const config = Context.get(configContext, ServerConfig.ServerConfig);
            if (
              !inside(directory, config.dbPath) ||
              !inside(directory, config.worktreesDir) ||
              config.devUrl !== undefined ||
              config.staticDir !== undefined
            )
              return yield* Effect.die("Synthetic server path guard refused configuration");
            const database = SqlitePersistence.layerFromPath(config.dbPath);
            const databaseContext = yield* Layer.build(database);
            const applicationContext = yield* Layer.build(
              ApplicationEvents.layer.pipe(Layer.provide(Layer.succeedContext(databaseContext))),
            );
            const eventStoreLayer = EventStore.layerFromOrchestrationEventStore.pipe(
              Layer.provide(Layer.succeedContext(applicationContext)),
            );
            const settingsLayer = ServerSettings.layerTest({
              workModeEnabled: options.workModeEnabled ?? false,
              providerInstances: { [instanceId]: { driver, enabled: true, config: {} } },
              defaultProjectScripts: [fixtureSetupScript],
              responseStreamingMode: "turn",
              worktreesDirectory: config.worktreesDir,
              previousWorktreesDirectories: [],
              sidebarAutoSettleAfterDays: null,
              sidebarAutoSettleOnMerge: true,
              enableProviderUpdateChecks: false,
              worktreeCleanup: {
                mode: "custom",
                rules: {
                  worktreeKeepWhen: "uncommitted-changes",
                  worktreeAfterDays: null,
                  worktreeSettledAfterDays: null,
                  worktreeOnMerge: true,
                  worktreeOnDelete: false,
                  worktreeUnchanged: false,
                },
              },
            }).pipe(Layer.orDie);
            const layer = Harness.layerWithRegistryAndServices(
              { name: "responsiveness-v1" },
              Registry.layerSingle(syntheticAdapter(directory, evidence)),
              {
                platformLayer,
                serverSettingsLayer: settingsLayer,
                databaseLayer: Layer.succeedContext(databaseContext),
                eventStoreLayer,
                serverConfigLayer: Layer.succeedContext(configContext),
                runEffectWorker: true,
                configureMcp: false,
              },
            );
            const context = Context.mergeAll(
              yield* Layer.build(layer).pipe(
                Effect.provideService(DiagnosticLane, "effect-worker"),
              ),
              applicationContext,
              configContext,
              yield* Layer.build(platformLayer),
            );
            evidence.mark("fixture.ready");
            return yield* use({
              directory,
              evidence,
              git,
              repository,
              context,
              config,
              platformLayer,
            });
          }).pipe(Scope.provide(scope), Effect.withTracer(evidence.tracer)),
        ),
      );
      // Close every resource scope before removal. Cleanup/evidence failures never turn a
      // failed/cancelled measurement into success or replace its primary cause.
      const closed = yield* Effect.exit(Scope.close(scope, outcome));
      // An uncertain resource close retains the directory for ROOT reconciliation.
      const cleanup = Exit.isSuccess(closed)
        ? yield* Effect.exit(
            Effect.tryPromise(() => NodeFSP.rm(directory, { recursive: true, force: false })),
          )
        : closed;
      const retained = yield* Effect.exit(
        Effect.tryPromise(() =>
          NodeFSP.writeFile(
            evidencePath,
            encodeEvidenceJson({
              diagnostic: "responsiveness-v1",
              metadata,
              nodeVersion: process.versions.node,
              storage: {
                root,
                directory,
                evidenceRoot,
                availableBytes: String(storage.bavail * storage.bsize),
                estimatedPeakBytes,
                reserveBytes,
              },
              outcome: Exit.isSuccess(outcome) ? "success" : "failure-or-cancellation",
              resourcesClosed: Exit.isSuccess(closed),
              cleanup: Exit.isSuccess(cleanup)
                ? "removed-exact-owned-root-after-scopes"
                : "unresolved",
              clocks:
                "Server performance.now milliseconds; persisted UTC timestamps remain separate; no browser clock subtraction",
              evidence,
            }),
            { flag: "wx" },
          ),
        ),
      );
      // @effect-diagnostics-next-line globalConsoleInEffect:off -- ROOT retains this exact compact evidence path outside disposable scratch.
      NodeConsole.log(
        encodeReceiptJson({
          diagnostic: "responsiveness-v1-receipt",
          evidencePath,
          cleanup: Exit.isSuccess(cleanup),
          retained: Exit.isSuccess(retained),
        }),
      );
      if (Exit.isFailure(outcome)) return yield* Effect.failCause(outcome.cause);
      if (Exit.isFailure(cleanup)) return yield* Effect.failCause(cleanup.cause);
      if (Exit.isFailure(retained)) return yield* Effect.failCause(retained.cause);
      return outcome.value;
    }),
  ).pipe(Effect.provide(NodeServices.layer));
}

class QualificationApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.auth)
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.orchestration)
  .add(EnvironmentHttpApi.groups.projects)
  .add(EnvironmentHttpApi.groups.pullRequests) {}
const decodeThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadDetailSnapshot)),
);
const decodeBounded = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot)),
);
const decodeHistory = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage)),
);
const decodeShell = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ShellSnapshot)),
);

const fileServices = Effect.fn("responsiveness.fileServices")(function* (fixture: Fixture) {
  const { context, evidence } = fixture;
  const sql = Context.get(context, SqlClient.SqlClient);
  const database = Layer.succeed(SqlClient.SqlClient, sql);
  const versionContext = yield* Layer.build(VersionServices.layer.pipe(Layer.provide(database)));
  const applications = Layer.succeed(
    ApplicationEvents.OrchestrationEventStore,
    Context.get(context, ApplicationEvents.OrchestrationEventStore),
  );
  // ReplayHarness's default EventStore already uses this SQL database. Use its
  // canonical application event store for global watermarks, never a counter.
  const base = Layer.mergeAll(
    Layer.succeedContext(context),
    Layer.succeedContext(versionContext),
    applications,
    fixture.platformLayer,
    Layer.succeed(ServerConfig.ServerConfig, fixture.config),
    ProjectStore.layer.pipe(Layer.provide(database)),
    IdAllocator.layer,
    CommandReceipts.layer.pipe(Layer.provide(database)),
  );
  const management = ThreadManagement.layer.pipe(Layer.provide(base));
  const enrichment = Layer.effect(
    ProjectEnrichment.ProjectEnrichmentService,
    Effect.gen(function* () {
      const changes = yield* PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>();
      yield* Effect.addFinalizer(() => PubSub.shutdown(changes));
      const empty = {
        repositoryIdentity: null,
        faviconPath: null,
        repositoryIdentityResolved: true,
      };
      return fixtureOnly<ProjectEnrichment.ProjectEnrichmentService["Service"]>({
        getAvailable: () => Effect.succeed(empty),
        peek: () => Effect.succeed(empty),
        request: () => Effect.void,
        invalidate: () => Effect.void,
        subscribeChanges: PubSub.subscribe(changes),
      });
    }),
  );
  const projectReads = ProjectService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        base,
        enrichment,
        WorkspacePaths.layer.pipe(Layer.provide(base)),
        IdAllocator.layer,
        LegacyV1ThreadImporter.layer.pipe(Layer.provide(base)),
      ),
    ),
  );
  const services = ShellMaterialization.layer.pipe(
    Layer.provideMerge(management),
    Layer.provideMerge(base),
    Layer.provideMerge(enrichment),
    Layer.provideMerge(projectReads),
    Layer.provideMerge(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("responsiveness-synthetic-loopback")),
      }),
    ),
  );
  const built = yield* Layer.build(services);
  const threads = Context.get(built, ThreadManagement.ThreadManagementService);
  const projections = Context.get(context, ProjectionStore.ProjectionStoreV2);
  const orchestrator = Context.get(context, Orchestrator.OrchestratorV2);
  const applicationsService = Context.get(built, ApplicationEvents.OrchestrationEventStore);
  const projects = Context.get(built, ProjectStore.ProjectStoreV2);
  const projectEvent = yield* applicationsService.appendProjectEvent({
    eventId: EventId.make("responsiveness:project-created"),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: iso,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Synthetic qualification",
      workspaceRoot: fixture.repository.cwd,
      defaultModelSelection: selection,
      scripts: [fixtureSetupScript],
      createdAt: iso,
      updatedAt: iso,
    },
  });
  yield* projects.apply(projectEvent);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("responsiveness:create"),
    threadId: targetId,
    projectId,
    title: "Synthetic foreground",
    modelSelection: selection,
    createdBy: "user",
    creationSource: "web",
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "qualification-0",
    worktreePath: fixture.repository.worktrees[0]!,
  });
  const sink = Context.get(context, EventSink.EventSinkV2);
  for (let index = 0; index < 16; index++) {
    const runId = RunId.make(`responsiveness:history-run:${index}`);
    const nodeId = NodeId.make(`responsiveness:history-node:${index}`);
    const messageId = MessageId.make(`responsiveness:history-message:${index}`);
    const common = { threadId: targetId, runId, nodeId, occurredAt: seededAt };
    yield* sink.write({
      events: [
        {
          ...common,
          id: EventId.make(`${runId}:created`),
          type: "run.created",
          payload: {
            id: runId,
            threadId: targetId,
            ordinal: index + 1,
            providerInstanceId: instanceId,
            modelSelection: selection,
            providerThreadId: null,
            userMessageId: messageId,
            rootNodeId: nodeId,
            activeAttemptId: null,
            status: "completed",
            requestedAt: seededAt,
            startedAt: seededAt,
            completedAt: seededAt,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        {
          ...common,
          id: EventId.make(`${messageId}:updated`),
          type: "message.updated",
          payload: {
            id: messageId,
            threadId: targetId,
            runId,
            nodeId,
            role: "user",
            text: `SYNTHETIC history ${index}`,
            attachments: [],
            streaming: false,
            createdAt: seededAt,
            updatedAt: seededAt,
            createdBy: "user",
            creationSource: "web",
          },
        },
        {
          ...common,
          id: EventId.make(`${runId}:item`),
          type: "turn-item.updated",
          payload: {
            id: TurnItemId.make(`${runId}:item`),
            threadId: targetId,
            runId,
            nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: seededAt,
            completedAt: seededAt,
            updatedAt: seededAt,
            type: "user_message",
            messageId,
            inputIntent: "turn_start",
            createdBy: "user",
            creationSource: "web",
            text: `SYNTHETIC history ${index}`,
            attachments: [],
          },
        },
      ],
    });
  }
  for (let index = 1; index < 8; index++) {
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`responsiveness:group:${index}`),
      threadId: ThreadId.make(`responsiveness:group:${index}`),
      projectId,
      title: `Synthetic settlement ${index}`,
      modelSelection: selection,
      createdBy: "user",
      creationSource: "web",
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: `qualification-${index}`,
      worktreePath: fixture.repository.worktrees[index]!,
    });
  }
  evidence.mark("file-services.seeded");
  return { built, threads, projections, orchestrator, applications: applicationsService, sql };
});

// Barriers describe service-entry intervals. Process observations below remain
// independent: a parked entry or drain alone never counts as Git overlap.
const makeEntryBarrier = Effect.fn("responsiveness.entryBarrier")(function* (
  evidence: Evidence,
  name: string,
  expected: number,
) {
  const entered = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  let count = 0;
  let enabled = false;
  return {
    entered: Deferred.await(entered),
    release: Deferred.succeed(release, undefined),
    arm: Effect.sync(() => {
      enabled = true;
    }),
    wrap: Effect.fn("responsiveness.entryBarrier.wrap")(function* <A, E, R>(
      effect: Effect.Effect<A, E, R>,
      data?: Record<string, unknown>,
    ) {
      evidence.mark(`${name}.entry`, data);
      if (enabled) {
        count++;
        if (count >= expected) yield* Deferred.succeed(entered, undefined);
        yield* Deferred.await(release);
      }
      return yield* effect.pipe(
        Effect.ensuring(Effect.sync(() => evidence.mark(`${name}.exit`, data))),
      );
    }),
    count: () => count,
  };
});

const makeFixtureTerminal = Effect.fn("responsiveness.makeTerminal")(function* (fixture: Fixture) {
  const real = yield* PtyAdapter.PtyAdapter;
  const environment = yield* HostProcess.Environment;
  const live = new Map<number, { process: PtyAdapter.PtyProcess; exited: Promise<void> }>();
  yield* Effect.addFinalizer(() =>
    Effect.forEach(
      [...live.values()],
      (entry) =>
        Effect.sync(() => entry.process.kill()).pipe(
          Effect.andThen(Effect.tryPromise(() => entry.exited)),
          Effect.orDie,
        ),
      { discard: true },
    ),
  );
  const guarded = PtyAdapter.PtyAdapter.of({
    spawn: Effect.fn("responsiveness.pty.spawn")(function* (input) {
      if (!inside(fixture.directory, input.cwd) || input.shell !== "/bin/bash")
        return yield* Effect.die("Fixture PTY refused shell/cwd outside its synthetic setup");
      // Discard login/rc flags; this is a diagnostic adapter, not a user's terminal.
      // The production script command and completion sentinel still travel through Manager.
      const process = yield* real.spawn({
        ...input,
        args: ["--noprofile", "--norc"],
        env: {
          ...environment,
          TERM: "xterm-256color",
          PS1: "SYNTHETIC> ",
        },
      });
      fixture.evidence.mark("setup.pty.spawn", { pid: process.pid, cwd: input.cwd });
      let resolveExit = () => {};
      const exited = new Promise<void>((resolve) => {
        resolveExit = resolve;
      });
      live.set(process.pid, { process, exited });
      const stopData = process.onData((data) =>
        fixture.evidence.mark("setup.pty.output", {
          pid: process.pid,
          text: data.slice(0, 4096),
          bytes: Buffer.byteLength(data),
          truncated: data.length > 4096,
        }),
      );
      process.onExit((event) => {
        fixture.evidence.mark("setup.pty.exit", { pid: process.pid, ...event });
        stopData();
        live.delete(process.pid);
        resolveExit();
      });
      return {
        pid: process.pid,
        write: (data: string) => {
          const normalized = data.replace(
            /__T3_SETUP_DONE___[a-zA-Z0-9-]{1,128}:/g,
            "__FIXTURE_SENTINEL__:",
          );
          const expected = ` ( ${fixtureSetupScript.command}\r); printf '\\n__FIXTURE_SENTINEL__:%s\\n' "$?"\r`;
          if (data !== ` ${fixtureSetupScript.command}\r` && normalized !== expected)
            throw new Error(
              "Synthetic PTY refused input outside its fixed setup command and production sentinel",
            );
          process.write(data);
        },
        resize: (cols: number, rows: number) => process.resize(cols, rows),
        kill: (signal?: string) => process.kill(signal),
        onData: (callback: (data: string) => void) => process.onData(callback),
        onExit: (callback: (event: PtyAdapter.PtyExitEvent) => void) => process.onExit(callback),
      } satisfies PtyAdapter.PtyProcess;
    }),
  });
  return yield* TerminalManager.makeWithOptions({
    logsDir: fixture.config.terminalLogsDir,
    ptyAdapter: guarded,
    shellResolver: () => "/bin/bash",
    env: environment,
    processTable: Effect.succeed([]),
    registerTerminalProcesses: (input) =>
      Effect.sync(() => fixture.evidence.mark("setup.process.register", { ...input })),
    unregisterTerminal: (input) =>
      Effect.sync(() => fixture.evidence.mark("setup.process.unregister", { ...input })),
  });
});

const composeFixtureServices = Effect.fn("responsiveness.composeServices")(function* (
  fixture: Fixture,
) {
  const files = yield* fileServices(fixture);
  const observedFrom = yield* files.applications.latestApplicationSequence;
  yield* files.applications.streamApplicationEvents({ afterSequence: observedFrom }).pipe(
    Stream.runForEach((stored) =>
      Effect.sync(() => fixture.evidence.mark("application.commit.observed", { stored })),
    ),
    Effect.forkScoped,
  );
  for (const target of [
    fixture.config.baseDir,
    fixture.config.worktreesDir,
    fixture.config.logsDir,
    fixture.config.attachmentsDir,
    fixture.config.browserArtifactsDir,
    fixture.config.providerStatusCacheDir,
  ]) {
    if (!inside(fixture.directory, target))
      return yield* Effect.die("Cleanup target escaped synthetic fixture");
  }
  fixture.evidence.mark("cleanup.boundaries", {
    home: NodePath.join(fixture.directory, "home"),
    worktrees: fixture.config.worktreesDir,
    previousWorktreesDirectories: [],
    logs: fixture.config.logsDir,
    attachments: fixture.config.attachmentsDir,
    browserArtifacts: fixture.config.browserArtifactsDir,
  });
  const withServices = <A, E, R, S>(context: Context.Context<S>, effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provide(Layer.succeedContext(context)));
  const { evidence } = fixture;
  const prBarrier = yield* makeEntryBarrier(evidence, "background.pr", 1);
  const settlementBarrier = yield* makeEntryBarrier(evidence, "background.settlement", 8);
  const statusBarrier = yield* makeEntryBarrier(evidence, "background.status", 1);
  const cleanupBarrier = yield* makeEntryBarrier(evidence, "background.cleanup", 1);
  const activation = yield* Deferred.make<void>();
  const provider: ServerProvider = {
    instanceId,
    driver,
    enabled: true,
    installed: true,
    version: "SYNTHETIC",
    checkedAt: iso,
    slashCommands: [],
    skills: [],
    status: "ready",
    auth: { status: "authenticated" },
    models: [
      {
        slug: selection.model,
        name: "Synthetic qualification",
        isCustom: true,
        capabilities: null,
      },
    ],
  };
  const catalog = [provider];
  const registry = Layer.succeed(
    ProviderRegistry.ProviderRegistry,
    fixtureOnly<ProviderRegistry.ProviderRegistry["Service"]>({
      getProviders: Effect.succeed(catalog),
      refresh: () => Effect.succeed(catalog),
      refreshWorkspaceSnapshot: () => Effect.succeed(catalog),
      streamChanges: Stream.never,
    }),
  );
  const identity = {
    canonicalKey: "fixture.invalid/owner/synthetic",
    provider: "github",
    displayName: "owner/synthetic",
    locator: {
      source: "git-remote" as const,
      remoteName: "origin",
      remoteUrl: fixture.repository.remote,
    },
  };
  // Hosting metadata is synthetic; every repository/worktree/status operation is real Git.
  const sourceProvider = SourceControlProvider.SourceControlProvider.of(
    fixtureOnly<SourceControlProvider.SourceControlProvider["Service"]>(
      {
        kind: SourceControlProviderKind.make("github"),
        listChangeRequests: ({ headSelector }) => {
          const branch = headSelector.split(":").at(-1)!;
          const index = Number(branch.replace("qualification-", ""));
          return Effect.succeed(
            Number.isInteger(index) && index >= 0 && index < 8
              ? [
                  {
                    provider: SourceControlProviderKind.make("github"),
                    number: index + 1,
                    title: `SYNTHETIC PR ${index + 1}`,
                    url: `https://fixture.invalid/owner/synthetic/pull/${index + 1}`,
                    baseRefName: "main",
                    headRefName: branch,
                    state: "open" as const,
                    updatedAt: Option.some(seededAt),
                  },
                ]
              : [],
          );
        },
      },
      [
        "headBranchProbe",
        "readChangeRequestTemplate",
        "repositoryNameFromRemoteUrl",
        "refineRepositoryIdentity",
        "resolveLink",
      ],
    ),
  );
  const services0 = Context.mergeAll(
    files.built,
    yield* Layer.build(
      Layer.mergeAll(
        layerUnusedFixtureServices,
        registry,
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Synthetic fixture refused external HTTP client use")),
        ),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
        Layer.mock(NativeStoreAuthority.NativeStoreAuthority)({
          trustProvider: fixtureOnly<
            NativeStoreAuthority.NativeStoreAuthority["Service"]["trustProvider"]
          >({
            readTrustSnapshot: () => {
              throw new Error("Synthetic fixture has no native authority");
            },
          }),
        }),
        Layer.mock(AnalyticsService.AnalyticsService)({
          record: () => Effect.void,
          recordOwners: () => Effect.void,
        }),
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () => Effect.succeed([]),
          resolveFileManagerRevealKind: () => Effect.succeed(undefined),
        }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () => Effect.succeed([]),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({ resolve: () => Effect.succeed([]) }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({
          current: Effect.succeed([]),
          streamChanges: Stream.make([]),
        }),
        Layer.mock(EnvironmentTheme.EnvironmentThemeService)({
          current: Effect.succeed([]),
          streamChanges: Stream.make([]),
        }),
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: () => Effect.succeed(undefined),
          listInstances: Effect.succeed([]),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.never,
        }),
        Layer.mock(ModelManifest.ModelManifest)({
          current: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
          refreshInBackground: Effect.void,
        }),
        Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
          resolve: () => Effect.succeed(identity),
        }),
        Layer.succeed(
          SourceControlProviderRegistry.SourceControlProviderRegistry,
          fixtureOnly<SourceControlProviderRegistry.SourceControlProviderRegistry["Service"]>({
            resolveLink: () => undefined,
            get: () => Effect.succeed(sourceProvider),
            resolve: () => Effect.succeed(sourceProvider),
            resolveHandle: () => Effect.succeed({ provider: sourceProvider, context: null }),
            discover: Effect.succeed([]),
          }),
        ),
        Layer.succeed(
          TextGeneration.TextGeneration,
          fixtureOnly<TextGeneration.TextGeneration["Service"]>({}),
        ),
        Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
      ),
    ),
  );
  // Later real contexts win over the fail-on-use RPC leaf inventory.
  const services1 = Context.mergeAll(
    services0,
    files.built,
    Context.make(
      CommandOutputHub.CommandOutputHub,
      Context.get(fixture.context, CommandOutputHub.CommandOutputHub),
    ),
  );
  const processRunner = yield* withServices(services1, Layer.build(ProcessRunner.layer));
  const services2 = Context.merge(services1, processRunner);
  const terminal = yield* withServices(
    services2,
    makeFixtureTerminal(fixture).pipe(Effect.provide(NodePtyAdapter.layer)),
  );
  const services3 = Context.add(services2, TerminalManager.TerminalManager, terminal);
  const scripts = yield* withServices(services3, ProjectSetupScriptRunner.make);
  const observedScripts = ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
    ...scripts,
    runForThread: Effect.fn("responsiveness.setup.runForThread")(function* (input) {
      evidence.mark("setup.start", { threadId: input.threadId });
      const result = yield* scripts.runForThread(input);
      if (result.status !== "started" || !result.completion) return result;
      return {
        ...result,
        completion: result.completion.pipe(
          Effect.tap((completion) =>
            Effect.sync(() =>
              evidence.mark("setup.completed", { threadId: input.threadId, ...completion }),
            ),
          ),
        ),
      };
    }),
  });
  const services4 = Context.add(
    services3,
    ProjectSetupScriptRunner.ProjectSetupScriptRunner,
    observedScripts,
  );
  const services5 = Context.add(services4, GitDriver.GitVcsDriver, fixture.git);
  const vcs = yield* withServices(
    services5,
    Layer.build(
      VcsDriverRegistry.layer.pipe(
        Layer.provideMerge(VcsProcess.layer),
        Layer.provide(VcsProjectConfig.layer),
      ),
    ),
  );
  const services6 = Context.merge(services5, vcs);
  const git = yield* withServices(services6, GitManager.make);
  const services7 = Context.add(services6, GitManager.GitManager, git);
  const services8 = Context.merge(
    services7,
    yield* withServices(services7, Layer.build(GitWorkflow.layer)),
  );
  const services9 = Context.merge(
    services8,
    yield* withServices(
      services8,
      Layer.build(
        Layer.mergeAll(
          WorktreeSetupTracker.layer,
          ProjectCloneTracker.layer,
          ManagedProjectFolders.layer,
          Keybindings.layer,
          CheckpointStore.layer,
          HostPowerMonitor.make().pipe((make) =>
            Layer.effect(HostPowerMonitor.HostPowerMonitor, make),
          ),
        ),
      ),
    ),
  );
  const services10 = Context.merge(
    services9,
    yield* withServices(
      services9,
      Layer.build(
        Layer.mergeAll(
          CheckpointDiffQuery.layer,
          ThreadLaunch.layer,
          ThreadSearch.layer,
          BackgroundPolicy.layer,
          ServerSecretStore.layer,
          ServerEnvironment.layerIdentity,
        ),
      ),
    ),
  );
  // A real PR service owns its normal cache/summary path; only host responses are fake.
  const prProvider: PullRequestProvider.PullRequestProviderApi = {
    kind: SourceControlProviderKind.make("github"),
    capabilities: {
      diff: false,
      comment: false,
      actions: [],
      mergeMethods: [],
      search: false,
      review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
      reviewers: { request: false, listCandidates: false },
    },
    getViewer: () => Effect.succeed("synthetic-only"),
    listChangeRequests: () => Effect.die("Unsupported synthetic PR capability: listChangeRequests"),
    getChangeRequest: () => Effect.die("Unsupported synthetic PR capability: getChangeRequest"),
    getChangeRequestActivity: () =>
      Effect.die("Unsupported synthetic PR capability: getChangeRequestActivity"),
    getViewerPermissions: () =>
      Effect.die("Unsupported synthetic PR capability: getViewerPermissions"),
    getDiff: () => Effect.die("Unsupported synthetic PR capability: getDiff"),
    runAction: () => Effect.die("Unsupported synthetic PR capability: runAction"),
    comment: () => Effect.die("Unsupported synthetic PR capability: comment"),
    submitReview: () => Effect.die("Unsupported synthetic PR capability: submitReview"),
    listReviewerCandidates: () =>
      Effect.die("Unsupported synthetic PR capability: listReviewerCandidates"),
    setReviewerRequest: () => Effect.die("Unsupported synthetic PR capability: setReviewerRequest"),
    replyToThread: () => Effect.die("Unsupported synthetic PR capability: replyToThread"),
    setReaction: () => Effect.die("Unsupported synthetic PR capability: setReaction"),
    setThreadResolution: () =>
      Effect.die("Unsupported synthetic PR capability: setThreadResolution"),
    getChangeRequestSummary: ({ number }) =>
      Effect.succeed({
        number,
        title: `SYNTHETIC PR ${number}`,
        url: `https://fixture.invalid/owner/synthetic/pull/${number}`,
        headBranch: `qualification-${number - 1}`,
        baseBranch: "main",
        state: "open",
        updatedAt: iso,
        closedAt: null,
        mergedAt: null,
      }),
  };
  const services11 = Context.merge(
    services10,
    yield* withServices(
      services10,
      Layer.build(
        Layer.mergeAll(
          Layer.succeed(
            PullRequestProviderRegistry.PullRequestProviderRegistry,
            PullRequestProviderRegistry.fromProviders([prProvider]),
          ),
          PullRequestFilesViewed.layer,
          SourceControlRateLimit.layer,
          Layer.effect(PullRequestReadCache.PullRequestReadCache, PullRequestReadCache.make).pipe(
            Layer.provide(KeyValueStore.layerMemory),
          ),
        ),
      ),
    ),
  );
  const services12 = Context.merge(
    services11,
    yield* withServices(services11, Layer.build(PullRequestService.layer)),
  );
  const gate = yield* ServerRuntimeStartup.makeCommandGate;
  const services13 = Context.add(
    services12,
    ServerRuntimeStartup.ServerRuntimeStartup,
    fixtureOnly<ServerRuntimeStartup.ServerRuntimeStartup["Service"]>({
      ...gate,
      markHttpListening: () => Effect.void,
    }),
  );
  const services14 = Context.merge(
    services13,
    yield* withServices(services13, Layer.build(EnvironmentAuth.layer)),
  );
  const environmentId = yield* Context.get(services14, ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const services15 = Context.add(services14, ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(environmentId),
    getDescriptor: Effect.succeed(descriptorOf(environmentId, "Responsiveness synthetic fixture")),
  });
  const wrapGit = (barrier: typeof prBarrier) =>
    Layer.succeed(GitManager.GitManager, {
      ...git,
      branchPullRequest: (input, options) =>
        barrier.wrap(git.branchPullRequest(input, options), { ...input }),
    });
  const pr = yield* withServices(
    services15,
    ThreadPullRequests.make.pipe(
      Effect.provide(wrapGit(prBarrier)),
      Effect.provideService(DiagnosticLane, "background.pr"),
    ),
  );
  const settlement = yield* withServices(
    services15,
    ThreadSettlement.make.pipe(
      Effect.provide(wrapGit(settlementBarrier)),
      Effect.provideService(DiagnosticLane, "background.settlement"),
    ),
  );
  const workflow = Context.get(services15, GitWorkflow.GitWorkflowService);
  const status = yield* withServices(
    services15,
    VcsStatusBroadcaster.make.pipe(
      Effect.provideService(DiagnosticLane, "background.status"),
      Effect.provideService(GitWorkflow.GitWorkflowService, {
        ...workflow,
        localStatus: (input) => statusBarrier.wrap(workflow.localStatus(input), { ...input }),
      }),
    ),
  );
  const services16 = Context.add(services15, VcsStatusBroadcaster.VcsStatusBroadcaster, status);
  const projections = files.projections;
  const cleanup = yield* withServices(
    services16,
    Layer.build(
      StorageCleanup.layer.pipe(
        Layer.provide(Layer.succeed(ServerActivation.ServerActivation, Effect.never)),
        Layer.provide(Layer.succeed(DiagnosticLane, "background.cleanup")),
        Layer.provide(
          Layer.succeed(ProjectionStore.ProjectionStoreV2, {
            ...projections,
            getShellSnapshot: (...args) =>
              cleanupBarrier.wrap(projections.getShellSnapshot(...args)),
          }),
        ),
      ),
    ),
  );
  const services17 = Context.merge(services16, cleanup);
  evidence.mark("composition.ready", {
    environmentId,
    provider: "synthetic-only",
    capturedRuntimeStop: false,
  });
  return {
    ...files,
    built: services17,
    environmentId,
    terminal,
    git,
    pr,
    settlement,
    status,
    cleanup: Context.get(services17, StorageCleanup.StorageCleanup),
    barriers: [prBarrier, settlementBarrier, statusBarrier, cleanupBarrier],
    activate: Effect.gen(function* () {
      yield* pr.start();
      yield* settlement.start();
      yield* Deferred.succeed(activation, undefined);
      yield* gate.signalCommandReady;
      evidence.mark("startup.command-ready");
    }).pipe(Effect.provide(Layer.succeedContext(services17))),
    commandReady: gate.signalCommandReady,
  };
});

const launchFixtureWeb = Effect.fn("responsiveness.launchWeb")(function* (
  fixture: Fixture,
  input: { base: string; fixtureId: string; environmentId: EnvironmentId },
) {
  const webRoot = NodePath.resolve(import.meta.dirname, "../../../../web");
  const requireWeb = NodeModule.createRequire(NodePath.join(webRoot, "package.json"));
  const vite = yield* Effect.tryPromise(
    () =>
      import(NodeURL.pathToFileURL(requireWeb.resolve("vite-plus")).href) as Promise<
        typeof import("vite-plus")
      >,
  );
  // Both installed web plugins expose an optional-options factory returning
  // Vite Plugin[]. Resolve from the web package, which owns these dependencies;
  // the server only needs their no-argument factory contract and Vite's types.
  type WebPluginModule = { readonly default: () => import("vite-plus").Plugin[] };
  const react = yield* Effect.tryPromise(
    (): Promise<WebPluginModule> =>
      import(NodeURL.pathToFileURL(requireWeb.resolve("@vitejs/plugin-react")).href),
  );
  const tailwind = yield* Effect.tryPromise(
    (): Promise<WebPluginModule> =>
      import(NodeURL.pathToFileURL(requireWeb.resolve("@tailwindcss/vite")).href),
  );
  if (typeof react.default !== "function" || typeof tailwind.default !== "function")
    return yield* Effect.die("Fixture web plugin factory contract unavailable");
  const entry = `import { startResponsivenessBrowserMeasurement } from "/src/jones/responsiveness/browserMeasurement.diagnostic.ts";
    globalThis.__responsiveness = await startResponsivenessBrowserMeasurement(${encodeBrowserInputJson(
      {
        syntheticFixture: "responsiveness-v1",
        fixtureId: input.fixtureId,
        environmentId: input.environmentId,
        visibleProbes: [{ name: "composer", selector: "[contenteditable=true]" }],
      },
    )});`;
  const server = yield* Effect.acquireRelease(
    Effect.tryPromise(() =>
      vite.createServer({
        configFile: false,
        envFile: false,
        envPrefix: [],
        root: webRoot,
        cacheDir: NodePath.join(fixture.directory, "vite-cache"),
        // Avoid the web config's dotenv loader, generated-route writer, warming and cloud settings.
        plugins: [
          react.default(),
          ...tailwind.default(),
          {
            name: "responsiveness-synthetic-entry",
            transformIndexHtml: (html) =>
              html.replace(
                '<script type="module" src="/src/bootstrap.ts"></script>',
                `<script type="module">${entry}</script>`,
              ),
          },
        ],
        resolve: { tsconfigPaths: true, dedupe: ["react", "react-dom"] },
        define: Object.fromEntries(
          [
            "VITE_WS_URL",
            "VITE_HTTP_URL",
            "VITE_T3CODE_RELAY_URL",
            "VITE_CLERK_PUBLISHABLE_KEY",
            "VITE_CLERK_JWT_TEMPLATE",
            "VITE_CLERK_CLI_OAUTH_CLIENT_ID",
            "VITE_RELAY_OTLP_TRACES_URL",
            "VITE_RELAY_OTLP_TRACES_DATASET",
            "VITE_RELAY_OTLP_TRACES_TOKEN",
            "VITE_HOSTED_APP_URL",
            "VITE_HOSTED_APP_CHANNEL",
            "T3CODE_DESKTOP_UPDATE_REPOSITORY",
          ].map((key) => [`import.meta.env.${key}`, '""']),
        ),
        server: {
          host: "127.0.0.1",
          port: 0,
          strictPort: false,
          fs: {
            strict: true,
            allow: [
              webRoot,
              NodePath.resolve(webRoot, "../../packages"),
              NodePath.resolve(webRoot, "../../node_modules"),
            ],
            deny: ["**/.env*", "**/.git/**", "**/.t3/**", "**/.codex/**", "**/*.{crt,pem,key}"],
          },
          headers: {
            "Content-Security-Policy":
              "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:*; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:",
          },
          proxy: Object.fromEntries(
            ["/api", "/ws", "/__qualification"].map((prefix) => [
              prefix,
              { target: input.base, ws: prefix === "/ws", changeOrigin: false },
            ]),
          ),
        },
      }),
    ),
    (server) => Effect.tryPromise(() => server.close()).pipe(Effect.orDie),
  );
  yield* Effect.tryPromise(() => server.listen());
  const address = server.httpServer?.address();
  if (!address || typeof address === "string")
    return yield* Effect.die("Fixture web requires its captured loopback listener");
  const origin = `http://127.0.0.1:${address.port}`;
  fixture.evidence.mark("web.listen", {
    origin,
    state: "fixture-only",
    dotenv: false,
    cache: NodePath.join(fixture.directory, "vite-cache"),
  });
  return origin;
});

const persistedReadback = Effect.fn("responsiveness.persistedReadback")(function* (services: {
  sql: SqlClient.SqlClient;
  applications: ApplicationEvents.OrchestrationEventStore["Service"];
}) {
  const runs =
    yield* services.sql`SELECT thread_id, run_id, payload_json FROM orchestration_v2_projection_runs ORDER BY thread_id, run_id LIMIT 1000`;
  const receipts =
    yield* services.sql`SELECT command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error FROM orchestration_command_receipts ORDER BY accepted_at, command_id LIMIT 1000`;
  const effects =
    yield* services.sql`SELECT effect_id, command_id, thread_id, effect_type, status, available_at, updated_at, completed_at, attempt_count, last_error FROM orchestration_v2_effect_outbox ORDER BY created_at, effect_id LIMIT 1000`;
  return {
    applicationSequence: yield* services.applications.latestApplicationSequence,
    runs,
    effects,
    receipts,
    bounds:
      "1000 rows per relation; synthetic payloads only; timestamps are persisted UTC, not browser clocks",
  };
});

// Socket timestamps are server-native request/response and decoded RPC frame
// times. They are not browser receipt/apply times or raw TCP packet timestamps.
export const launchResponsivenessSockets = Effect.fn("responsiveness.launchSockets")(function* (
  fixture: Fixture,
) {
  const services = yield* composeFixtureServices(fixture);
  const listening = yield* Layer.build(
    NodeHttpServer.layer(NodeHttp.createServer, {
      host: "127.0.0.1",
      port: 0,
      websocket: { perMessageDeflate: true },
    }),
  );
  const address = Context.get(listening, HttpServer.HttpServer).address;
  if (!("port" in address)) return yield* Effect.die("Qualification requires loopback TCP");
  const base = `http://127.0.0.1:${address.port}`;
  const fixtureId = NodePath.basename(fixture.directory);
  const sessions = Context.get(services.built, SessionStore.SessionStore);
  const credential = yield* sessions.issue({
    subject: "responsiveness-synthetic-browser",
    method: "browser-session-cookie",
    scopes: AuthStandardClientScopes,
  });
  const cookie = `${sessions.cookieName}=${credential.token}`;
  const web =
    process.env.JONES_RESPONSIVENESS_LAUNCH === "1"
      ? yield* launchFixtureWeb(fixture, { base, fixtureId, environmentId: services.environmentId })
      : undefined;
  const config = {
    ...fixture.config,
    host: "127.0.0.1",
    port: address.port,
    ...(web === undefined ? {} : { devUrl: new URL(web), devAllowedOrigins: [web] }),
  };
  const routes = Layer.mergeAll(
    HttpRouter.add(
      "GET",
      "/__qualification/manifest",
      Effect.sync(() =>
        HttpServerResponse.jsonUnsafe({
          syntheticFixture: "responsiveness-v1",
          fixtureId,
          fullAppRoutes: true,
          routeAssembly:
            "exported production auth/metadata/orchestration/project/PR/static/WS subset; not private server.ts assembly",
          providerRegistry: "synthetic-only",
          state: "new-file-backed-disposable",
          environmentId: services.environmentId,
          capturedRuntimeStop: false,
          // @effect-diagnostics-next-line globalDateInEffect:off -- Native epoch/monotonic clock evidence bounds browser/server correlation; using the Effect clock would misrepresent the measured native clock.
          serverEpochMilliseconds: Date.now(),
          serverMonotonicMilliseconds: performance.now(),
        }),
      ),
    ),
    // Genuine file-backed fixture session; token stays in a scoped HttpOnly cookie.
    HttpRouter.add(
      "GET",
      "/__qualification/session",
      Effect.sync(() =>
        HttpServerResponse.empty({
          status: 302,
          headers: {
            location: "/",
            "set-cookie": `${cookie}; Path=/; HttpOnly; SameSite=Strict`,
            "cache-control": "no-store",
          },
        }),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/__qualification/readback",
      persistedReadback(services).pipe(Effect.map(HttpServerResponse.jsonUnsafe)),
    ),
    HttpRouter.add(
      "POST",
      "/__qualification/finish",
      Effect.gen(function* () {
        fixture.evidence.mark("browser.finish.request");
        const finish = fixture.evidence.signals.get("browser.finish");
        if (finish) yield* Effect.addFinalizer(() => Deferred.succeed(finish, undefined));
        return HttpServerResponse.jsonUnsafe({ accepted: true });
      }),
    ),
    HttpApiBuilder.layer(QualificationApi).pipe(
      Layer.provide(AuthHttp.layer),
      Layer.provide(ServerHttp.layerServerEnvironmentHttpApi),
      Layer.provide(OrchestrationHttp.layer),
      Layer.provide(ProjectHttp.layer),
      Layer.provide(PullRequestHttp.layer),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
    ),
    ServerHttp.layerStaticAndDevRoute,
    Ws.layer,
  ).pipe(Layer.provide(ServerHttp.layerHttpCompression), Layer.provide(NodeHttpPlatform.layer));
  yield* Layer.build(
    HttpRouter.serve(routes, { disableListenLog: true }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeedContext(services.built),
          Layer.succeedContext(listening),
          Layer.succeed(ServerConfig.ServerConfig, config),
        ),
      ),
    ),
  );
  fixture.evidence.mark("socket.listen", { base, productionRoutes: true, web: web ?? null });
  return {
    ...services,
    base,
    fixtureId,
    cookie,
    web,
    headers: { cookie, [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION) },
    ws: `ws://127.0.0.1:${address.port}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`,
  };
});

type WireItem = OrchestrationV2ThreadStreamItem | OrchestrationV2ShellStreamItem;
const untilMarker = Effect.fn("responsiveness.untilMarker")(function* <E>(
  stream: Stream.Stream<WireItem, E>,
  evidence: Evidence,
  label: string,
) {
  const items: WireItem[] = [];
  yield* stream.pipe(
    Stream.tap((item) =>
      Effect.sync(() => {
        evidence.mark(`frame:${label}:${item.kind}`, {
          sequence: "sequence" in item ? item.sequence : null,
        });
        items.push(item);
      }),
    ),
    Stream.takeUntil((item) => item.kind === "synchronized"),
    Stream.runDrain,
  );
  return items;
});

const sampleLoop = (evidence: Evidence) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const histogram = NodePerfHooks.monitorEventLoopDelay({ resolution: 5 });
      histogram.enable();
      const samples = evidence.loopSamples;
      let scheduled = performance.now() + 5;
      // @effect-diagnostics-next-line globalTimersInEffect:off -- The accepted protocol measures native event-loop scheduling delay against performance.now; an Effect scheduler would change this evidence. The scoped close clears this exact timer on success, failure and cancellation.
      const timer = setInterval(() => {
        const observed = performance.now();
        if (samples.length < 4096)
          samples.push({ scheduled, observed, delay: Math.max(0, observed - scheduled) });
        scheduled = observed + 5;
      }, 5);
      let closed = false;
      return {
        samples,
        close: () => {
          if (closed) return;
          closed = true;
          clearInterval(timer);
          histogram.disable();
          evidence.mark("loop.native-histogram", {
            resolutionMilliseconds: 5,
            count: histogram.count,
            minNanoseconds: histogram.count > 0 ? histogram.min : null,
            maxNanoseconds: histogram.max,
            meanNanoseconds: Number.isFinite(histogram.mean) ? histogram.mean : null,
          });
        },
      };
    }),
    (sampler) =>
      Effect.sync(() => {
        sampler.close();
        evidence.mark("loop-sampler.closed", {
          samples: sampler.samples.length,
          truncated: sampler.samples.length === 4096,
        });
      }),
  );

const launchForeground = Effect.fn("responsiveness.launchForeground")(function* (
  fixture: Fixture,
  socket: Effect.Success<ReturnType<typeof launchResponsivenessSockets>>,
) {
  const id = ThreadId.make("responsiveness:launched");
  const output = yield* Deferred.make<void>();
  const launchFailure = yield* Deferred.make<never, Error>();
  fixture.evidence.signals.set(`output:${id}`, output);
  const sequence = yield* socket.applications.latestApplicationSequence;
  const timeline = yield* socket.orchestrator
    .streamStoredEventsFrom({ threadId: id, afterSequence: sequence })
    .pipe(
      Stream.runForEach((stored) =>
        Effect.gen(function* () {
          if (!("event" in stored)) return;
          const event = stored.event;
          fixture.evidence.mark("launch.persisted-event", {
            sequence: stored.sequence,
            type: event.type,
            occurredAt: DateTime.formatIso(event.occurredAt),
            payload: event.payload,
          });
          if (
            event.type === "run.updated" &&
            ["failed", "cancelled", "interrupted"].includes(event.payload.status)
          )
            yield* Deferred.fail(
              launchFailure,
              new Error(
                `Synthetic fixture launch ended ${event.payload.status}; inspect persisted launch events`,
              ),
            );
        }),
      ),
      Effect.forkScoped,
    );
  fixture.evidence.mark("launch.request", { threadId: id });
  const launcher = Context.get(socket.built, ThreadLaunch.ThreadLaunchService);
  const launched = yield* launcher
    .launch({
      commandId: CommandId.make("responsiveness:launch"),
      threadId: id,
      projectId,
      title: "Synthetic foreground worktree",
      generateTitle: false,
      modelSelection: selection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "web",
      workspaceStrategy: {
        type: "worktree",
        baseRef: "main",
        branch: "qualification-foreground",
        startFromOrigin: true,
      },
      runSetupScript: true,
      initialMessage: { text: "SYNTHETIC qualification launch", attachments: [] },
    })
    .pipe(Effect.provideService(DiagnosticLane, "foreground.launch"));
  fixture.evidence.mark("launch.accepted", { threadId: launched.threadId });
  yield* bounded(Effect.raceFirst(Deferred.await(output), Deferred.await(launchFailure)));
  const settled = yield* bounded(
    socket.threads.waitForThread({ projectId, threadId: id, timeoutMs: 45_000 }),
  );
  assert.equal(settled.timedOut, false);
  assert.equal(settled.run?.status, "completed");
  const projection = yield* socket.threads.getThreadProjection(id);
  fixture.evidence.mark("launch.persisted-readback", {
    threadId: id,
    runs: projection.runs.map((run) => ({
      id: run.id,
      status: run.status,
      requestedAt: run.requestedAt,
      startedAt: run.startedAt,
      completedAt: run.completedAt,
    })),
    worktreePath: projection.thread.worktreePath,
    providerTurns: projection.providerTurns,
  });
  assert.isTrue(inside(fixture.directory, projection.thread.worktreePath ?? ""));
  assert.isNotNull(settled.run?.startedAt);
  yield* Fiber.interrupt(timeline);
  return projection;
});

const composedLoad = Effect.fn("responsiveness.composedLoad")(function* (
  fixture: Fixture,
  socket: Effect.Success<ReturnType<typeof launchResponsivenessSockets>>,
) {
  const [pr, settlement, status, cleanup] = socket.barriers;
  yield* Effect.forEach(socket.barriers, (barrier) => barrier.arm, { discard: true });
  const cleanupFiber = yield* socket.cleanup.runNow.pipe(
    Effect.tap((report) =>
      Effect.sync(() => fixture.evidence.mark("background.cleanup.report", { report })),
    ),
    Effect.forkScoped,
  );
  const statusFiber = yield* socket.status.streamStatus({ cwd: fixture.repository.cwd }).pipe(
    Stream.tap((event) =>
      Effect.sync(() => fixture.evidence.mark("background.status.frame", { event })),
    ),
    Stream.runDrain,
    Effect.forkScoped,
  );
  yield* socket.activate;
  // All eight settlement groups must actually enter, plus PR/status/cleanup.
  // Waiting for drains first would serialize away the accepted load.
  yield* bounded(
    Effect.forEach(socket.barriers, (barrier) => barrier.entered, {
      concurrency: "unbounded",
      discard: true,
    }),
  );
  fixture.evidence.mark("background.all-entered", {
    counts: socket.barriers.map((barrier) => barrier.count()),
  });
  const foregroundEntered = yield* Deferred.make<void>();
  const foreground = yield* Effect.gen(function* () {
    yield* Deferred.succeed(foregroundEntered, undefined);
    return yield* launchForeground(fixture, socket);
  }).pipe(Effect.forkScoped);
  yield* Deferred.await(foregroundEntered);
  fixture.evidence.mark("background.release-for-launch");
  yield* Effect.forEach([pr!, settlement!, status!, cleanup!], (barrier) => barrier.release, {
    discard: true,
  });
  const pulls = Context.get(socket.built, PullRequestService.PullRequestService);
  const summaries = yield* Effect.forEach(
    Array.from({ length: 8 }, (_, index) => index + 1),
    (number) =>
      pulls
        .summary({ projectId, host: "fixture.invalid", repository: "owner/synthetic", number })
        .pipe(
          Effect.tap((summary) =>
            Effect.sync(() =>
              fixture.evidence.mark("background.synthetic-pr-summary", {
                number,
                state: summary.state,
              }),
            ),
          ),
        ),
    { concurrency: 8 },
  );
  assert.equal(summaries.length, 8);
  const projection = yield* bounded(Fiber.join(foreground));
  yield* bounded(socket.pr.drain);
  yield* bounded(socket.settlement.drain);
  yield* bounded(Fiber.join(cleanupFiber));
  yield* bounded(socket.cleanup.drain);
  yield* Fiber.interrupt(statusFiber);
  fixture.evidence.mark("background.drained");
  // Report intersection lengths, including zero. These observations do not
  // assert a concurrent-checkout budget or manufacture a passing threshold.
  const launchStart = fixture.evidence.stamps.find((stamp) => stamp.name === "launch.request")!.at;
  const outputAt = fixture.evidence.stamps.find(
    (stamp) => stamp.name === "synthetic-provider.first-output",
  )!.at;
  const processes = fixture.evidence.processes.filter(
    (process) => process.spawn >= launchStart && process.spawn <= outputAt,
  );
  const overlaps = processes.flatMap((left, index) =>
    processes.slice(index + 1).flatMap((right) => {
      const end = Math.min(left.exit ?? outputAt, right.exit ?? outputAt, outputAt);
      const start = Math.max(left.spawn, right.spawn, launchStart);
      return end > start
        ? [
            {
              pids: [left.pid, right.pid],
              lanes: [left.lane, right.lane],
              start,
              end,
              milliseconds: end - start,
            },
          ]
        : [];
    }),
  );
  fixture.evidence.mark("composition.overlap", {
    launchStart,
    outputAt,
    processes: processes.length,
    overlaps,
    foregroundLaunchOverlaps: overlaps.filter(
      (overlap) =>
        overlap.lanes.includes("foreground.launch") &&
        overlap.lanes.some((lane) => lane.startsWith("background.")),
    ),
    actualForegroundProcessOverlap: overlaps.some(
      (overlap) =>
        overlap.lanes.includes("foreground.launch") &&
        overlap.lanes.some((lane) => lane.startsWith("background.")),
    )
      ? "observed"
      : "unexercised; service entry/drain is insufficient",
  });
  return projection;
});

export const responsivenessBrowserLauncher = Effect.fn("responsiveness.browserLauncher")(
  function* () {
    if (process.env.JONES_RESPONSIVENESS_LAUNCH !== "1")
      return yield* Effect.die("Explicit fixture launcher opt-in required");
    const lifetime = Number(required("LIFETIME_MS"));
    if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > 1_800_000)
      return yield* Effect.die("Explicit launcher lifetime must be 1..1800000 milliseconds");
    return yield* withResponsivenessFixture(
      (fixture) =>
        Effect.gen(function* () {
          const finish = yield* Deferred.make<void>();
          fixture.evidence.signals.set("browser.finish", finish);
          const socket = yield* launchResponsivenessSockets(fixture);
          yield* sampleLoop(fixture.evidence);
          yield* socket.activate;
          // One ordinary completed turn establishes real provider-thread/run history
          // for subsequent browser Send/Stop and Work Mode timing observations.
          yield* launchForeground(fixture, socket);
          // @effect-diagnostics-next-line globalConsoleInEffect:off -- Only synthetic loopback URL and fixture identity; never the session token.
          NodeConsole.log(
            encodeBrowserReadyJson({
              diagnostic: "responsiveness-browser-ready",
              fixtureId: socket.fixtureId,
              url: `${socket.web}/__qualification/session`,
              api: socket.base,
              finish: "POST /__qualification/finish",
              readback: "GET /__qualification/readback",
              lifetimeMilliseconds: lifetime,
            }),
          );
          yield* Deferred.await(finish).pipe(
            Effect.timeoutOrElse({
              duration: lifetime,
              orElse: () => Effect.sync(() => fixture.evidence.mark("browser.lifetime-expired")),
            }),
          );
          fixture.evidence.mark("browser.persisted-readback", yield* persistedReadback(socket));
          assert.equal(fixture.evidence.overflow, false, "Browser fixture evidence was truncated");
          yield* bounded(socket.pr.drain);
          yield* bounded(socket.settlement.drain);
          yield* bounded(socket.cleanup.drain);
        }),
      { workModeEnabled: process.env.JONES_RESPONSIVENESS_WORK_MODE === "1" },
    );
  },
);

export const responsivenessScenario = Effect.fn("responsiveness.scenario")(function* (
  mode: "idle" | "reader-demand" | "composed",
  workModeEnabled: boolean,
) {
  return yield* withResponsivenessFixture(
    (fixture) =>
      Effect.gen(function* () {
        const { evidence } = fixture;
        const socket = yield* launchResponsivenessSockets(fixture);
        yield* socket.commandReady;
        const sampler = yield* sampleLoop(evidence);
        const launched =
          mode === "composed"
            ? yield* composedLoad(fixture, socket)
            : yield* launchForeground(fixture, socket);
        const sqliteVersion = yield* socket.sql`SELECT sqlite_version() AS version`;
        evidence.mark("versions", { sqliteVersion });
        const settings = ServerSettings.layerTest({
          workModeEnabled,
          responseStreamingMode: "turn",
        });
        const readCounts = { snapshots: 0, timingRecords: 0 };
        const observedProjection = ProjectionStore.ProjectionStoreV2.of({
          ...socket.projections,
          getShellSnapshot: (...args) =>
            Effect.suspend(() => {
              readCounts.snapshots++;
              return socket.projections.getShellSnapshot(...args);
            }),
          getThreadRecords: (...args) =>
            Effect.suspend(() => {
              readCounts.timingRecords++;
              return socket.projections.getThreadRecords(...args);
            }),
        });
        const twoSweeps = yield* Deferred.make<void>();
        const scheduler = Context.get(yield* Layer.build(Scheduler.layer), Scheduler.Scheduler);
        let sweepCount = 0;
        const scheduled = Scheduler.Scheduler.of({
          register: (name, run) =>
            scheduler.register(
              name,
              Effect.gen(function* () {
                const ordinal = ++sweepCount;
                evidence.mark("work-mode.scheduler.entry", { ordinal, workModeEnabled });
                yield* run;
                evidence.mark("work-mode.scheduler.completed", { ordinal, ...readCounts });
                if (ordinal >= 2) yield* Deferred.succeed(twoSweeps, undefined);
              }),
            ),
        });
        const workMode = Context.get(
          yield* Layer.build(
            WorkMode.layer.pipe(
              Layer.provide(
                Layer.succeed(
                  EventStore.EventStoreV2,
                  Context.get(fixture.context, EventStore.EventStoreV2),
                ),
              ),
              Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, observedProjection)),
              Layer.provide(Layer.succeed(Orchestrator.OrchestratorV2, socket.orchestrator)),
              Layer.provide(settings),
              Layer.provide(Layer.succeed(Scheduler.Scheduler, scheduled)),
            ),
          ),
          WorkMode.WorkMode,
        );
        const measured = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
          process.env.JONES_RESPONSIVENESS_PHASE === "warmup"
            ? effect
            : measure(name, effect, evidence.measurements);
        const historyAnchor = yield* measureHttpGet({
          url: `${socket.base}/api/orchestration/threads/${targetId}/bounded`,
          headers: socket.headers,
        }).pipe(Effect.uninterruptible);
        assert.equal(historyAnchor.status, 200);
        const historyWindow = yield* decodeBounded(
          Buffer.from(historyAnchor.decodedBody).toString(),
        );
        assert.isNotNull(
          historyWindow.historyCursor,
          "Seed must exercise a real older-history cursor",
        );
        const cursor = historyWindow.historyCursor!;
        // A real SELECT entry barrier establishes reader demand. Joining this
        // fiber establishes completion, rather than assuming an empty queue drained.
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const reader =
          mode !== "idle"
            ? yield* Effect.gen(function* () {
                yield* socket.sql
                  .withTransaction(
                    Effect.gen(function* () {
                      yield* socket.sql`SELECT COUNT(*) AS count FROM orchestration_v2_projection_threads`;
                      evidence.mark("background-reader.entered");
                      yield* Deferred.succeed(entered, undefined);
                      yield* Deferred.await(release);
                    }),
                  )
                  .pipe(NodeSqliteClient.readOnly);
                evidence.mark("background-reader.completed");
              }).pipe(Effect.forkScoped)
            : null;
        if (reader !== null) yield* bounded(Deferred.await(entered));
        yield* workMode.start;
        const foregroundEntered = yield* Deferred.make<void>();
        const probes = yield* Effect.gen(function* () {
          evidence.mark("foreground.entered", { mode, workModeEnabled });
          yield* Deferred.succeed(foregroundEntered, undefined);
          const projection = yield* measured(
            "thread-open:service",
            socket.threads.getThreadSnapshot(targetId),
          );
          const raw = yield* measured(
            "initial-shell:read",
            socket.sql
              .withTransaction(socket.projections.readShellSnapshot())
              .pipe(NodeSqliteClient.readOnly),
          );
          const shell = yield* measured("initial-shell:decode", raw);
          const headers = socket.headers;
          const get = (name: string, path: string) =>
            measured(
              name,
              Effect.gen(function* () {
                evidence.mark(`http:${name}:request`);
                // The shared seam has a native ten-second timeout, no AbortSignal.
                // Await its completion before cancellation can retire this socket scope.
                const response = yield* measureHttpGet({ url: socket.base + path, headers }).pipe(
                  Effect.uninterruptible,
                );
                evidence.mark(`http:${name}:response`, {
                  status: response.status,
                  wireBytes: response.wireBytes,
                  decodedBytes: response.decodedBodyBytes,
                });
                return response;
              }),
            );
          const httpThread = yield* get("thread-open", `/api/orchestration/threads/${targetId}`);
          const httpShell = yield* get("initial-shell", "/api/orchestration/shell");
          const historyPage = yield* measured(
            "history-page:service",
            socket.threads.getThreadHistoryPage(targetId, cursor),
          );
          const httpHistory = yield* get(
            "history-page",
            `/api/orchestration/threads/${targetId}/history?cursor=${encodeURIComponent(cursor)}`,
          );
          evidence.mark("foreground.completed");
          return { projection, shell, httpThread, httpShell, historyPage, httpHistory };
        }).pipe(Effect.forkScoped);
        yield* bounded(Deferred.await(foregroundEntered));
        // Release immediately after foreground entry, never after its completion:
        // reader implementations queue these reads and must not deadlock the fixture.
        yield* Deferred.succeed(release, undefined);
        const result = yield* bounded(Fiber.join(probes));
        if (reader !== null) yield* bounded(Fiber.join(reader));
        yield* bounded(Deferred.await(twoSweeps));
        sampler.close();
        evidence.mark("loop-sampler", {
          scope: "foreground reads and Work Mode sweeps",
          intervalMilliseconds: 5,
          samples: sampler.samples.length,
          truncated: sampler.samples.length === 4096,
        });
        // Decoding, assertions, EXPLAIN and reporting are outside measured windows.
        assert.equal(result.httpThread.status, 200);
        assert.equal(result.httpShell.status, 200);
        assert.equal(result.httpHistory.status, 200);
        const wireHistory = yield* decodeHistory(
          Buffer.from(result.httpHistory.decodedBody).toString(),
        );
        assert.deepEqual(wireHistory, result.historyPage);
        assert.isAbove(wireHistory.items.length, 0);
        assert.equal(wireHistory.snapshotSequence, historyWindow.snapshotSequence);
        assert.equal(
          new Set(
            wireHistory.items.map(
              (item) => `${item.sourceThreadId}:${item.sourceItemId}:${item.position}`,
            ),
          ).size,
          wireHistory.items.length,
        );
        const wireThread = yield* decodeThread(
          Buffer.from(result.httpThread.decodedBody).toString(),
        );
        const wireShell = yield* decodeShell(Buffer.from(result.httpShell.decodedBody).toString());
        assert.equal(wireThread.projection.thread.id, targetId);
        assert.equal(wireShell.projects.length, 1);
        assert.equal(wireShell.threads.length, 9);
        assert.isAtMost(wireThread.snapshotSequence, wireShell.snapshotSequence);
        assert.equal(
          wireShell.snapshotSequence,
          yield* socket.applications.latestApplicationSequence,
        );
        assert.include(
          result.shell.threads.map((thread) => thread.id),
          targetId,
        );
        if (!workModeEnabled) assert.deepEqual(readCounts, { snapshots: 0, timingRecords: 0 });
        else {
          assert.isAbove(readCounts.snapshots, 0);
          assert.isAbove(readCounts.timingRecords, 0);
        }
        evidence.mark("work-mode.read-counts", {
          ...readCounts,
          workModeEnabled,
          schedulerSweeps: sweepCount,
          routingEvidence:
            "SQL transaction db.connection and db.lock_wait_ms attributes; no forced readOnly wrapper",
          timingCoverage:
            readCounts.timingRecords > 0 ? "completed synthetic provider history" : "unexercised",
        });
        const wsClient = yield* openMeasuredWsClient({ url: socket.ws, cookie: socket.cookie });
        const initial = yield* bounded(
          untilMarker(
            wsClient.client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({
              requestCompletionMarker: true,
            }),
            evidence,
            "shell",
          ),
        );
        assert.equal(initial[0]?.kind, "snapshot");
        assert.equal(initial.filter((item) => item.kind === "synchronized").length, 1);
        const threadFrames = yield* bounded(
          untilMarker(
            wsClient.client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
              threadId: targetId,
              requestCompletionMarker: true,
              acceptBoundedSnapshot: true,
            }),
            evidence,
            "thread",
          ),
        );
        assert.equal(threadFrames[0]?.kind, "snapshot");
        assert.equal(threadFrames.filter((item) => item.kind === "synchronized").length, 1);
        evidence.mark("socket.totals", { ...wsClient.recorder.totals() });
        yield* wsClient.close;
        const queries = yield* queryEvidence(evidence.measurements).pipe(
          Effect.provideService(SqlClient.SqlClient, socket.sql),
          NodeSqliteClient.readOnly,
        );
        evidence.mark("query-evidence", { queries });
        evidence.mark("final.persisted-readback", yield* persistedReadback(socket));
        assert.equal(
          evidence.overflow,
          false,
          "Evidence bounds must not hide incomplete observations",
        );
        evidence.mark("coverage", {
          mode,
          workModeEnabled,
          historyPaging: "real older cursor; service/HTTP equality and snapshot-sequence checks",
          actualLaunch: launched.thread.id,
          composedBackground:
            mode === "composed"
              ? "consult entry/process overlap intervals and drains"
              : "idle control",
          browser: "unexercised; opt-in launcher required",
          syntheticProvider:
            "real effect worker invocation/output and persisted completed run; native provider unmeasured",
          readerOverlap:
            reader === null
              ? "idle control"
              : "reader transaction entry and foreground entry receipts; consult timeline for actual queued interval",
        });
      }),
    { workModeEnabled },
  );
});
