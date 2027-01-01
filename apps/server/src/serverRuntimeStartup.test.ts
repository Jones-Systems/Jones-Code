/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases in this upstream suite were written with service mocks before this rule */
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ProjectId, CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Stream from "effect/Stream";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as OrchestrationMilestones from "./milestones/OrchestrationMilestones.ts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Duration from "effect/Duration";
import * as TestClock from "effect/testing/TestClock";

import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as GitManager from "./git/GitManager.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as ServerConfig from "./config.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServiceLauncherClient from "./cloud/serviceLauncherClient.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./cloud/serviceProtocol.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as Keybindings from "./keybindings.ts";
import * as EffectWorker from "./orchestration-v2/EffectWorker.ts";
import * as LegacyV1ThreadImporter from "./orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProviderRuntimeRecovery from "./orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ThreadLaunch from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as AgentAwarenessRelay from "./relay/AgentAwarenessRelay.ts";
import { ServerActivation } from "./serverActivation.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import * as ThreadMetadataReads from "./jones/orchestration/threadMetadataReads.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as SqlClient from "effect/sql/SqlClient";
import * as Background from "./background/BackgroundPolicy.ts";
import { resolveServerParallelismProfile } from "./jones/serverParallelism/config.ts";
import * as EffectOutbox from "./orchestration-v2/EffectOutbox.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as SupersededTerminalTrace from "./jones/orchestration/SupersededTerminalTrace.ts";
import { unusedCorePorts } from "./jones/testing/UnusedCorePorts.testkit.ts";

// The same startup harness exercises Jones recovery and the upstream welcome and guest gates.
const startupFixture = Effect.fnUntraced(function* (options: {
  readonly cwd: string;
  readonly scenario?: string;
  readonly config?: Pick<ServerConfig.ServerConfig["Service"], "autoBootstrapProjectFromCwd">;
  readonly settings?: Partial<typeof DEFAULT_SERVER_SETTINGS>;
  readonly launchThread?: ThreadLaunch.ThreadLaunchService["Service"]["launch"];
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly startMilestones?: OrchestrationMilestones.OrchestrationMilestones["Service"]["start"];
}) {
  const { scenario } = options;
  const projectId = ProjectId.make("bootstrap-project");
  const instanceId = ProviderInstanceId.make(scenario === "disabled-default" ? "custom" : "codex");
  const heartbeat = yield* Deferred.make<{ threadCount: number; projectCount: number }>();
  const existingId = ThreadId.make("bootstrap-existing-root");
  // The store's welcome lookup skips subagent threads, so a project with only a
  // subagent thread has no welcome thread, as upstream now looks it up.
  const welcomeLookups: ProjectId[] = [];
  let launchCalls = 0;
  const recovery = {
    terminalizedRuns: 0,
    stoppedSessions: 0,
    closedRequests: 0,
    retiredEffects: 0,
    requeuedEffects: 0,
  };
  const imports = { importedThreadCount: 0, importedMessageCount: 0 };
  const sql = yield* SqlClient.SqlClient;
  const dependencies = Layer.mergeAll(
    Layer.mock(Background.BackgroundPolicy)({ shouldRunHostWork: Effect.succeed(false) }),
    Layer.mock(ThreadMetadataReads.ThreadMetadataReads)({
      count:
        scenario === "count-failure"
          ? Effect.fail(
              new ThreadMetadataReads.ThreadMetadataReadError({
                cause: "synthetic count failure",
              }),
            )
          : Effect.succeed(7),
    }),
    NodeCrypto.layer,
    Path.layer,
    Layer.succeed(SqlClient.SqlClient, sql),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      findWelcomeThreadId: (id) =>
        Effect.sync(() => {
          welcomeLookups.push(id);
          return scenario === "existing-root" ? existingId : null;
        }),
    }),
    Layer.mock(EventSink.EventSinkV2)({
      supersededTerminalTrace: SupersededTerminalTrace.make(),
    }),
    Layer.mock(EffectOutbox.EffectOutboxV2)({}),
    Layer.mock(ServerConfig.ServerConfig)({
      ...(yield* ServerConfig.deriveServerPaths(options.cwd, undefined).pipe(
        Effect.provide(Path.layer),
      )),
      baseDir: options.cwd,
      logLevel: "Error",
      traceMinLevel: "Info",
      traceTimingEnabled: false,
      traceBatchWindowMs: 200,
      traceMaxBytes: 1024,
      traceMaxFiles: 1,
      otlpTracesUrl: undefined,
      otlpMetricsUrl: undefined,
      otlpLogsUrl: undefined,
      otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
      otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
      otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
      otelEnvironment: OtelEnvironment.none,
      staticDir: undefined,
      devAllowedOrigins: [],
      desktopBootstrapToken: undefined,
      logWebSocketEvents: false,
      serverParallelism: resolveServerParallelismProfile(undefined),
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
      mode: "web",
      cwd: options.cwd,
      host: "localhost",
      port: 3773,
      devUrl: undefined,
      noBrowser: true,
      startupPresentation: "browser",
      autoBootstrapProjectFromCwd: options.config?.autoBootstrapProjectFromCwd ?? false,
    }),
    Layer.mock(Keybindings.Keybindings)({ start: Effect.void }),
    Layer.mock(DirectEndpoints.DirectEndpoints)({}),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(options.providers ?? []),
    }),
    Layer.mock(OrchestrationMilestones.OrchestrationMilestones)({
      start: options.startMilestones ?? (() => Effect.void),
    }),
    // Shutdown stops local device helpers; these cases never reach shutdown work.
    Layer.mock(DeviceService.DeviceService)({ stopLocalHelpers: Effect.void }),
    Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
      pendingThreadCount: Effect.succeed(0),
      reconcileShells: Effect.succeed(imports),
      importPendingTranscripts: Effect.succeed(imports),
    }),
    Layer.mock(ProviderRuntimeRecovery.ProviderRuntimeRecoveryService)({
      recover: Effect.succeed(recovery),
      prepareForShutdown: Effect.void,
      reconcile: () => Effect.succeed(recovery),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      ...unusedCorePorts(),
      recoverCodexFailover: Effect.void,
      recoverSelfSettlements: Effect.void,
      recoverUsageLimitObligations: Effect.void,
      recoverDelegatedTasks: Effect.void,
      recoverRemoteTaskQuestions:
        scenario === "refused-question"
          ? Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "synthetic refused question notice",
              }),
            )
          : Effect.void,
      recoverPlannedUpdateQueues: Effect.void,
    }),
    Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ shutdown: Effect.void }),
    Layer.mock(AgentAwarenessRelay.AgentAwarenessRelay)({ start: () => Effect.void }),
    Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({ runOnce: () => Effect.never }),
    ServerLifecycleEvents.layer,
    Layer.mock(ServerSettings.ServerSettingsService)({
      start: Effect.void,
      getSettings: Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        defaultModelSelection:
          scenario === "disabled-default" ? { instanceId, model: "custom-model" } : null,
        providerInstances:
          scenario === undefined
            ? DEFAULT_SERVER_SETTINGS.providerInstances
            : {
                [instanceId]: {
                  driver: ProviderDriverKind.make("codex"),
                  enabled: false,
                  config: {},
                },
              },
        ...options.settings,
      }),
    }),
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getDescriptor: Effect.succeed({
        environmentId: EnvironmentId.make("bootstrap-environment"),
        label: "Test environment",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0-test",
        capabilities: { repositoryIdentity: true },
      }),
    }),
    Layer.mock(ProjectStore.ProjectStoreV2)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      relocateScratchProject: Effect.void,
    }),
    Layer.mock(ProjectService.ProjectService)({
      snapshot: Effect.succeed({ projects: [], updatedAt: "2026-01-01T00:00:00Z" }),
      bootstrap: () =>
        scenario === "project-failure"
          ? Effect.die("project bootstrap failed")
          : scenario === "project-refused"
            ? Effect.fail(
                new ProjectService.ProjectInvalidError({ projectId, detail: "refused folder" }),
              )
            : Effect.succeed({
                created: true,
                project: {
                  id: projectId,
                  title: "Project",
                  workspaceRoot: options.cwd,
                  repositoryIdentity: null,
                  faviconPath: null,
                  scripts: [],
                  createdAt: "2026-01-01T00:00:00Z",
                  updatedAt: "2026-01-01T00:00:00Z",
                  deletedAt: null,
                  defaultModelSelection:
                    scenario === "disabled-default" ? { instanceId, model: "custom-model" } : null,
                },
              }),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      countThreads: () => Effect.succeed(0),
      listActiveShellIndex: () => Effect.succeed([]),
    }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      launch: (input) => {
        launchCalls++;
        if (options.launchThread) return options.launchThread(input);
        assert.equal(input.modelSelection.instanceId, instanceId);
        assert.equal(input.workspaceStrategy.type, "auto");
        return scenario === "launch-failure"
          ? Effect.fail(
              new ThreadLaunch.ThreadLaunchError({
                operation: "create-thread",
                commandId: CommandId.make("bootstrap-command"),
                projectId,
                cause: "test launch failure",
              }),
            )
          : Effect.fail(
              new ThreadManagement.ThreadManagementProviderInstanceDisabledError({
                projectId,
                instanceId,
              }),
            );
      },
    }),
    Layer.mock(ServiceLauncherClient.ServiceLauncherClient)({
      managed: false,
      protocol: undefined,
      requiresQualifiedTrialGate: false,
      prepareTrial: () => Effect.undefined,
    }),
    Layer.mock(GitVcsDriver.GitVcsDriver)({}),
    Layer.mock(GitWorkflowService.GitWorkflowService)({}),
    Layer.mock(AnalyticsService.AnalyticsService)({
      status: Effect.succeed({ effectiveTier: "minimal", configuredTier: "minimal" }),
      record: (event, properties) =>
        event === "server.boot.heartbeat"
          ? Deferred.succeed(heartbeat, {
              threadCount: Number(properties?.threadCount),
              projectCount: Number(properties?.projectCount),
            }).pipe(Effect.as(true))
          : Effect.succeed(false),
      recordOwners: () => Effect.void,
    }),
    // No provider logins or Connect link, so startup records no owners.
    FileSystem.layerNoop({}),
    Layer.mock(ServerSecretStore.ServerSecretStore)({ get: () => Effect.succeedNone }),
    Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    Layer.mock(ExternalLauncher.ExternalLauncher)({}),
    Layer.mock(HttpServer.HttpServer)({
      address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
    }),
  );
  return {
    dependencies,
    heartbeat,
    existingId,
    projectId,
    welcomeLookups,
    launchCalls: () => launchCalls,
  };
});

const layerStartupDependencies = (options: Parameters<typeof startupFixture>[0]) =>
  Layer.unwrap(startupFixture(options).pipe(Effect.map(({ dependencies }) => dependencies))).pipe(
    Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

it.effect.each([
  "disabled-codex",
  "disabled-default",
  "launch-failure",
  "project-failure",
  "project-refused",
  "existing-root",
  "subagent-only",
  "count-failure",
  "refused-question",
] as const)("keeps bootstrap launch failures separate from project failures: %s", (scenario) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { dependencies, heartbeat, existingId, projectId, welcomeLookups, launchCalls } =
        yield* startupFixture({
          scenario,
          cwd: "/bootstrap-project",
          config: { autoBootstrapProjectFromCwd: true },
        });
      yield* Effect.gen(function* () {
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        yield* startup.markHttpListening(
          NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
        );
        const ready = yield* Effect.exit(startup.awaitCommandReady);
        assert.equal(Exit.isSuccess(ready), scenario !== "project-failure");
        const { events } = yield* (yield* ServerLifecycleEvents.ServerLifecycleEvents).snapshot;
        const welcome = events.find((event) => event.type === "welcome");
        if (scenario === "project-failure") {
          assert.isUndefined(welcome);
        } else {
          assert.isDefined(welcome);
          if (welcome?.type === "welcome") {
            assert.equal(
              welcome.payload.bootstrapProjectId,
              scenario === "project-refused" ? undefined : projectId,
            );
            if (scenario === "existing-root")
              assert.equal(welcome.payload.bootstrapThreadId, existingId);
            else assert.isUndefined(welcome.payload.bootstrapThreadId);
            // The web first-run gate needs this to open the Welcome page on a new install.
            assert.equal(
              welcome.payload.bootstrapProjectCreated,
              scenario === "project-refused" ? undefined : true,
            );
          }
        }
        if (scenario !== "project-failure" && scenario !== "project-refused") {
          assert.deepEqual(welcomeLookups, [projectId]);
          assert.equal(launchCalls(), scenario === "existing-root" ? 0 : 1);
          const counts = yield* Deferred.await(heartbeat);
          assert.deepEqual(counts, {
            threadCount: scenario === "count-failure" ? 0 : 7,
            projectCount: 0,
          });
        }
      }).pipe(
        Effect.provide(
          ServerRuntimeStartup.layerWithOptions().pipe(Layer.provideMerge(dependencies)),
        ),
        Effect.provideService(ServerActivation, Effect.void),
      );
    }),
  ).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("starts the bootstrap thread on a visible model when the default is hidden", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-startup-hidden-default-" });
    const instanceId = ProviderInstanceId.make("codex");
    const launched: Array<ThreadLaunch.ThreadLaunchInput["modelSelection"]> = [];
    const dependencies = layerStartupDependencies({
      cwd,
      config: { autoBootstrapProjectFromCwd: true },
      settings: {
        defaultModelSelection: { instanceId, model: "hidden" },
        providerModelPreferences: { [instanceId]: { hiddenModels: ["hidden"], modelOrder: [] } },
      },
      providers: [
        {
          instanceId,
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          status: "ready",
          version: null,
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00Z",
          models: ["hidden", "shown"].map((slug) => ({
            slug,
            name: slug,
            isCustom: false,
            capabilities: null,
          })),
          slashCommands: [],
          skills: [],
        },
      ],
      launchThread: (input) => {
        launched.push(input.modelSelection);
        return Effect.fail(
          new ThreadManagement.ThreadManagementProviderInstanceDisabledError({
            projectId: input.projectId,
            instanceId,
          }),
        );
      },
    });
    yield* Effect.gen(function* () {
      const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
      yield* startup.markHttpListening(NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773));
      yield* startup.awaitCommandReady;
    }).pipe(
      Effect.provide(
        ServerRuntimeStartup.layerWithOptions().pipe(Layer.provideMerge(dependencies)),
      ),
      Effect.provideService(ServerActivation, Effect.never),
    );
    assert.deepEqual(launched, [{ instanceId, model: "shown" }]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

// Jones: upstream folded serverRuntimeStartup.autoPull.test.ts into this case on its real-layer
// harness; this file keeps the Jones mock harness, so the case also pins the managed launcher's
// trial order: readiness waits for prepareTrial, and auto-pull runs only after the trial commits
// and activation completes.
it.effect("parks automatic pull until activation without delaying command readiness", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const activation = yield* Deferred.make<void>();
      const prepared = yield* Deferred.make<void>();
      const commitTrial = yield* Deferred.make<void>();
      const statusCalled = yield* Deferred.make<{
        readonly root: string;
        readonly activatedWhenCalled: boolean;
      }>();
      const statusInterrupted = yield* Deferred.make<void>();
      const cwd = "/auto-pull-project";
      const updatedAt = "2026-01-01T00:00:00.000Z";
      const snapshot = {
        projects: [
          {
            id: ProjectId.make("auto-pull-project"),
            title: "Auto pull project",
            workspaceRoot: cwd,
            repositoryIdentity: null,
            defaultModelSelection: null,
            scripts: [],
            createdAt: updatedAt,
            updatedAt,
            deletedAt: null,
          },
        ],
        updatedAt,
      };
      const recovery = {
        terminalizedRuns: 0,
        stoppedSessions: 0,
        closedRequests: 0,
        retiredEffects: 0,
        requeuedEffects: 0,
      };
      const importSummary = { importedThreadCount: 0, importedMessageCount: 0 };
      const sql = yield* SqlClient.SqlClient;
      const dependencies: Layer.Layer<
        Layer.Services<ReturnType<typeof ServerRuntimeStartup.layerWithOptions>>
      > = Layer.mergeAll(
        Layer.mock(ThreadMetadataReads.ThreadMetadataReads)({
          count: Effect.succeed(0),
          list: () => Effect.succeed({ snapshotSequence: 0, threads: [] }),
        }),
        Layer.mock(ServerConfig.ServerConfig)({
          ...(yield* ServerConfig.deriveServerPaths(cwd, undefined).pipe(
            Effect.provide(Path.layer),
          )),
          baseDir: cwd,
          logLevel: "Error",
          traceMinLevel: "Info",
          traceTimingEnabled: false,
          traceBatchWindowMs: 200,
          traceMaxBytes: 1024,
          traceMaxFiles: 1,
          otlpTracesUrl: undefined,
          otlpMetricsUrl: undefined,
          otlpLogsUrl: undefined,
          otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
          otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
          otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
          otelEnvironment: OtelEnvironment.none,
          staticDir: undefined,
          devAllowedOrigins: [],
          desktopBootstrapToken: undefined,
          logWebSocketEvents: false,
          serverParallelism: resolveServerParallelismProfile(undefined),
          tailscaleServeEnabled: false,
          tailscaleServePort: 443,
          mode: "desktop",
          cwd,
          host: "localhost",
          port: 3773,
          devUrl: undefined,
          noBrowser: true,
          startupPresentation: "browser",
          autoBootstrapProjectFromCwd: false,
        }),
        Layer.succeed(SqlClient.SqlClient, sql),
        FileSystem.layerNoop({}),
        Layer.succeed(HostProcess.Environment, {}),
        Layer.mock(Background.BackgroundPolicy)({ shouldRunHostWork: Effect.succeed(true) }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
        Layer.mock(EventSink.EventSinkV2)({
          supersededTerminalTrace: SupersededTerminalTrace.make(),
        }),
        Layer.mock(EffectOutbox.EffectOutboxV2)({}),
        Layer.mock(Keybindings.Keybindings)({ start: Effect.void }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(OrchestrationMilestones.OrchestrationMilestones)({ start: () => Effect.void }),
        // Shutdown stops local device helpers; these cases never reach shutdown work.
        Layer.mock(DeviceService.DeviceService)({ stopLocalHelpers: Effect.void }),
        Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
          pendingThreadCount: Effect.succeed(0),
          reconcileShells: Effect.succeed(importSummary),
          importPendingTranscripts: Effect.succeed(importSummary),
        }),
        Layer.mock(ProviderRuntimeRecovery.ProviderRuntimeRecoveryService)({
          recover: Effect.succeed(recovery),
          prepareForShutdown: Effect.void,
          reconcile: () => Effect.succeed(recovery),
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({
          ...unusedCorePorts(),
          recoverCodexFailover: Effect.void,
          recoverSelfSettlements: Effect.void,
          recoverUsageLimitObligations: Effect.void,
          recoverDelegatedTasks: Effect.void,
          recoverRemoteTaskQuestions: Effect.void,
          recoverPlannedUpdateQueues: Effect.void,
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ shutdown: Effect.void }),
        Layer.mock(AgentAwarenessRelay.AgentAwarenessRelay)({ start: () => Effect.void }),
        Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
          runOnce: () => Effect.never,
          awaitWork: () => Effect.never,
          runActionOnce: () => Effect.never,
          runUrgentOnce: () => Effect.never,
        }),
        Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({
          publish: (event) => Effect.succeed({ ...event, sequence: 1 }),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          start: Effect.void,
          getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, defaultAutoPull: true }),
        }),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("auto-pull-environment"),
            label: "Test environment",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          }),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          listShells: () => Effect.succeed(snapshot.projects),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          relocateScratchProject: Effect.void,
        }),
        Layer.mock(ProjectService.ProjectService)({ snapshot: Effect.succeed(snapshot) }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          countThreads: () => Effect.succeed(0),
        }),
        Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
        Layer.mock(ServiceLauncherClient.ServiceLauncherClient)({
          managed: true,
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          requiresQualifiedTrialGate: false,
          prepareTrial: () =>
            Deferred.succeed(prepared, undefined).pipe(
              Effect.andThen(Deferred.await(commitTrial)),
              Effect.as(undefined),
            ),
        }),
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          statusDetailsRemote: (root) =>
            Effect.gen(function* () {
              const activatedWhenCalled = yield* Deferred.isDone(activation);
              yield* Deferred.succeed(statusCalled, { root, activatedWhenCalled });
              return yield* Effect.never;
            }).pipe(Effect.onInterrupt(() => Deferred.succeed(statusInterrupted, undefined))),
        }),
        Layer.mock(GitWorkflowService.GitWorkflowService)({}),
        Layer.mock(AnalyticsService.AnalyticsService)({
          status: Effect.succeed({ effectiveTier: "minimal", configuredTier: "minimal" }),
          record: () => Effect.succeed(false),
        }),
        // No provider logins or Connect link, so startup records no owners.
        FileSystem.layerNoop({}),
        Layer.mock(ServerSecretStore.ServerSecretStore)({ get: () => Effect.succeedNone }),
        NodeCrypto.layer,
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
        Layer.mock(ExternalLauncher.ExternalLauncher)({}),
        Layer.mock(HttpServer.HttpServer)({
          address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
        }),
        Path.layer,
      );

      yield* Effect.gen(function* () {
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        yield* startup.markHttpListening(
          NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
        );

        // Race both receipts and startup failure so a failed phase cannot leave the test waiting.
        yield* Effect.raceFirst(
          Effect.raceFirst(Deferred.await(prepared), Deferred.await(statusCalled)),
          startup.awaitCommandReady.pipe(
            Effect.andThen(Effect.die("Command readiness completed before trial preparation.")),
          ),
        );
        assert.isFalse(yield* Deferred.isDone(activation));
        assert.isFalse(yield* Deferred.isDone(statusCalled));
        assert.isTrue(yield* Deferred.isDone(prepared));

        yield* Deferred.succeed(commitTrial, undefined);
        yield* Deferred.await(activation);
        const call = yield* Deferred.await(statusCalled);
        assert.strictEqual(call.root, cwd);
        assert.isTrue(call.activatedWhenCalled);
        yield* startup.awaitCommandReady;
      }).pipe(
        Effect.provide(
          ServerRuntimeStartup.layerWithOptions({
            activate: Deferred.succeed(activation, undefined).pipe(Effect.asVoid),
            awaitAuxiliaryParked: Effect.void,
          }).pipe(Layer.provide(dependencies)),
        ),
        Effect.provideService(ServerActivation, Deferred.await(activation)),
      );
      assert.isTrue(yield* Deferred.isDone(statusInterrupted));
    }),
  ).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("reads pending guest requests before commands are accepted", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-startup-milestones-" });
    const readAllowed = yield* Deferred.make<void>();
    const order: Array<string> = [];
    const record = (step: string) => Effect.sync(() => void order.push(step));
    yield* Effect.gen(function* () {
      const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
      const lifecycleEvents = yield* ServerLifecycleEvents.ServerLifecycleEvents;
      // The welcome event is the last phase before activation.
      const welcomed = yield* lifecycleEvents.stream.pipe(
        Stream.filter((event) => event.type === "welcome"),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* startup.markHttpListening(NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773));
      yield* Fiber.join(welcomed);
      // Lets a startup that does not wait for the read run on to activation.
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 100 }));
      yield* Deferred.succeed(readAllowed, undefined);
      yield* startup.awaitCommandReady;
    }).pipe(
      Effect.provide(
        ServerRuntimeStartup.layerWithOptions({ activate: record("activated") }).pipe(
          Layer.provideMerge(
            layerStartupDependencies({
              cwd,
              startMilestones: () =>
                Deferred.await(readAllowed).pipe(Effect.andThen(record("guest requests read"))),
            }),
          ),
        ),
      ),
      Effect.provideService(ServerActivation, Effect.never),
    );
    assert.deepEqual(order, ["guest requests read", "activated"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("queues commands until startup signals readiness", () =>
  Effect.gen(function* () {
    const gate = yield* ServerRuntimeStartup.makeCommandGate;
    const count = yield* Ref.make(0);
    const queued = yield* gate
      .enqueueCommand(Ref.updateAndGet(count, (value) => value + 1))
      .pipe(Effect.forkScoped);

    yield* Effect.yieldNow;
    assert.equal(yield* Ref.get(count), 0);
    yield* gate.signalCommandReady;
    assert.equal(yield* Fiber.join(queued), 1);
  }),
);

it.effect("automatic pull backs off failing checkouts and paces slow ones", () =>
  Effect.gen(function* () {
    const attempts: string[] = [];
    let slowFails = true;
    let bigScan = Duration.seconds(20);
    const git = Layer.mock(GitVcsDriver.GitVcsDriver)({
      statusDetailsRemote: (cwd: string) =>
        Effect.suspend(() => {
          attempts.push(cwd);
          if (cwd === "/big") {
            return TestClock.adjust(bigScan).pipe(
              Effect.as({ isRepo: true, isDefaultBranch: false, branch: "feature" } as never),
            );
          }
          return cwd === "/slow" && slowFails
            ? Effect.fail(new Error("Git command timed out.") as never)
            : Effect.succeed({
                isRepo: true,
                branch: "main",
                isDefaultBranch: true,
                hasUpstream: true,
                aheadCount: 0,
                behindCount: 0,
              } as never);
        }),
    });
    const workflow = Layer.mock(GitWorkflowService.GitWorkflowService)({});
    const projects = ["/slow", "/fast"].map(
      (workspaceRoot) => ({ id: ProjectId.make(workspaceRoot), workspaceRoot }) as never,
    );
    const pacing: ServerRuntimeStartup.AutoPullPacing = {
      interval: Duration.seconds(30),
      roots: new Map(),
    };
    const pass = ServerRuntimeStartup.autoPullProjects(
      projects,
      { ...DEFAULT_SERVER_SETTINGS, defaultAutoPull: true },
      pacing,
    ).pipe(Effect.provide([git, workflow]));
    const passAfter = (seconds: number) =>
      Effect.gen(function* () {
        attempts.length = 0;
        yield* TestClock.adjust(Duration.seconds(seconds));
        yield* pass;
        return [...attempts].sort();
      });

    yield* pass;
    // Failures wait 30 s, 60 s, 120 s, ... before the next try; healthy roots keep every pass.
    assert.deepStrictEqual(yield* passAfter(30), ["/fast", "/slow"]);
    assert.deepStrictEqual(yield* passAfter(30), ["/fast"]);
    assert.deepStrictEqual(yield* passAfter(30), ["/fast", "/slow"]);
    assert.deepStrictEqual(yield* passAfter(60), ["/fast"]);
    slowFails = false;
    assert.deepStrictEqual(yield* passAfter(60), ["/fast", "/slow"]);
    assert.strictEqual(pacing.roots.get("/slow")?.consecutiveFailures, 0);
    assert.deepStrictEqual(yield* passAfter(30), ["/fast", "/slow"]);

    // A scan that succeeds but takes 20 s waits 4x its duration (80 s) before the next one.
    const projectsBig = [{ id: ProjectId.make("/big"), workspaceRoot: "/big" }] as never;
    const bigPass = ServerRuntimeStartup.autoPullProjects(
      projectsBig,
      { ...DEFAULT_SERVER_SETTINGS, defaultAutoPull: true },
      pacing,
    ).pipe(Effect.provide([git, workflow]));
    const bigPassAfter = (seconds: number) =>
      Effect.gen(function* () {
        attempts.length = 0;
        yield* TestClock.adjust(Duration.seconds(seconds));
        yield* bigPass;
        return attempts.length;
      });
    yield* bigPass;
    bigScan = Duration.zero;
    assert.strictEqual(yield* bigPassAfter(30), 0);
    assert.strictEqual(yield* bigPassAfter(30), 0);
    assert.strictEqual(yield* bigPassAfter(30), 1);
    // Once the scan is fast again, it runs on every pass.
    assert.strictEqual(yield* bigPassAfter(30), 1);
  }),
);

it.effect("automatic pull backs off a project folder that is gone or not a repository", () =>
  Effect.gen(function* () {
    const attempts: string[] = [];
    // What the Git driver returns when the project folder was deleted: a success, not a failure.
    const git = Layer.mock(GitVcsDriver.GitVcsDriver)({
      statusDetailsRemote: (cwd: string) =>
        Effect.sync(() => {
          attempts.push(cwd);
          return {
            isRepo: false,
            hasPrimaryRemote: false,
            defaultBranch: null,
            isDefaultBranch: false,
            branch: null,
            upstreamRef: null,
            hasUpstream: false,
            aheadCount: 0,
            behindCount: 0,
            aheadOfDefaultCount: 0,
          };
        }),
    });
    const workflow = Layer.mock(GitWorkflowService.GitWorkflowService)({});
    const pacing: ServerRuntimeStartup.AutoPullPacing = {
      interval: Duration.seconds(30),
      roots: new Map(),
    };
    const pass = ServerRuntimeStartup.autoPullProjects(
      [{ id: ProjectId.make("/gone"), workspaceRoot: "/gone" }],
      { ...DEFAULT_SERVER_SETTINGS, defaultAutoPull: true },
      pacing,
    ).pipe(Effect.provide([git, workflow]));

    yield* pass;
    for (let i = 0; i < 5; i++) {
      yield* TestClock.adjust(Duration.seconds(30));
      yield* pass;
    }
    // Six passes over three minutes: a missing folder must not spawn Git on every one of them.
    assert.isBelow(attempts.length, 6);
  }),
);

it.effect("automatic pull only updates enabled, behind, clean default-branch checkouts", () =>
  Effect.gen(function* () {
    const pulled: string[] = [];
    const workingTreeReads: string[] = [];
    const facts = (cwd: string) => ({
      isRepo: true,
      branch: cwd === "/feature" ? "feature" : "main",
      isDefaultBranch: cwd !== "/feature",
      hasUpstream: true,
      aheadCount: cwd === "/ahead" ? 1 : 0,
      behindCount: cwd === "/current" ? 0 : 1,
    });
    const git = Layer.mock(GitVcsDriver.GitVcsDriver)({
      statusDetailsRemote: (cwd: string) =>
        Effect.gen(function* () {
          // Ahead/behind must come from the fetch this pass waits for, not old references.
          assert.isTrue(yield* GitVcsDriver.AwaitStatusFetch);
          return facts(cwd) as never;
        }),
      // The working-tree scan is the expensive part, so only a behind checkout may pay for it.
      statusDetailsLocal: (cwd: string) =>
        Effect.sync(() => {
          workingTreeReads.push(cwd);
          return {
            ...facts(cwd),
            ...(cwd === "/switched" ? { branch: "feature", isDefaultBranch: false } : {}),
            hasWorkingTreeChanges: cwd === "/dirty",
          } as never;
        }),
      pullCurrentBranch: (cwd) =>
        Effect.sync(() => {
          pulled.push(cwd);
          return { status: "pulled" as const, refName: "main", upstreamRef: "origin/main" };
        }),
    });
    const workflow = GitWorkflowService.layer.pipe(
      Layer.provide([
        git,
        Layer.mock(GitManager.GitManager)({}),
        Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
          resolve: ({ cwd }) =>
            Effect.succeed({ repository: { rootPath: cwd } } as VcsDriverRegistry.VcsDriverHandle),
        }),
        FileSystem.layerNoop({ realPath: Effect.succeed }),
      ]),
    );
    const project = (workspaceRoot: string) =>
      ({ id: ProjectId.make(workspaceRoot), workspaceRoot }) as never;
    const overrides = (entries: Record<string, boolean>) => ({
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: Object.fromEntries(
        Object.entries(entries).map(([root, defaultAutoPull]) => [
          ProjectId.make(root),
          { defaultAutoPull },
        ]),
      ),
    });

    yield* ServerRuntimeStartup.autoPullProjects(
      [
        project("/clean"),
        project("/current"),
        project("/dirty"),
        project("/ahead"),
        project("/feature"),
        project("/switched"),
        project("/disabled"),
      ],
      overrides({
        "/clean": true,
        "/current": true,
        "/dirty": true,
        "/ahead": true,
        "/feature": true,
        "/switched": true,
        "/disabled": false,
      }),
    ).pipe(Effect.provide([git, workflow]));

    assert.deepStrictEqual(pulled, ["/clean"]);
    // Roots are checked concurrently, so the read order is not fixed.
    assert.deepStrictEqual(workingTreeReads.toSorted(), ["/clean", "/dirty", "/switched"]);

    pulled.length = 0;
    yield* ServerRuntimeStartup.autoPullProjects(
      [project("/inherited"), project("/opted-out"), project("/dirty")],
      { ...overrides({ "/opted-out": false }), defaultAutoPull: true },
    ).pipe(Effect.provide([git, workflow]));
    assert.deepStrictEqual(pulled, ["/inherited"]);
  }),
);

it.effect("holds recovery, activation and queued commands before the trial grant", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const trialEntered = yield* Deferred.make<void>();
      const grant = yield* Deferred.make<void>();
      const gate = yield* ServerRuntimeStartup.makeCommandGate;
      const calls = yield* Ref.make<ReadonlyArray<string>>([]);
      const record = (label: string) => Ref.update(calls, (current) => [...current, label]);
      const queued = yield* gate.enqueueCommand(record("command")).pipe(Effect.forkScoped);
      const startup = yield* ServerRuntimeStartup.runOrderedV2StartupPhases({
        awaitTrialCommit: Deferred.succeed(trialEntered, undefined).pipe(
          Effect.andThen(Deferred.await(grant)),
          Effect.andThen(record("reservation")),
        ),
        importLegacyShells: record("legacy"),
        recover: record("provider"),
        recoverUsageLimitObligations: record("usage-limit-obligations"),
        recoverCodexFailover: record("codex-failover"),
        recoverSelfSettlements: record("self-settlements"),
        recoverDelegatedTasks: record("delegated"),
        recoverRemoteTaskQuestions: record("remote-questions"),
        recoverPlannedUpdateQueues: record("planned-queues"),
        startEffectWorker: record("worker"),
        autoBootstrap: record("bootstrap"),
      }).pipe(
        Effect.andThen(record("activation")),
        Effect.andThen(gate.signalCommandReady),
        Effect.forkScoped,
      );
      yield* Deferred.await(trialEntered);
      assert.deepEqual(yield* Ref.get(calls), []);
      yield* Deferred.succeed(grant, undefined);
      yield* Fiber.join(startup);
      yield* Fiber.join(queued);
      assert.deepEqual(yield* Ref.get(calls), [
        "reservation",
        "legacy",
        "provider",
        "usage-limit-obligations",
        "codex-failover",
        "self-settlements",
        "delegated",
        "remote-questions",
        "planned-queues",
        "worker",
        "bootstrap",
        "activation",
        "command",
      ]);
    }),
  ),
);

it.effect("a failed native trial fails readiness and leaves every recovery step held", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const gate = yield* ServerRuntimeStartup.makeCommandGate;
      const calls = yield* Ref.make<ReadonlyArray<string>>([]);
      const record = Ref.update(calls, (current) => [...current, "must not dispatch"]);
      const failure = new ServerRuntimeStartup.ServerRuntimeStartupError({
        mode: "desktop",
        host: "127.0.0.1",
        port: 4888,
        cause: "Synthetic mismatched commit identity",
      });
      const queued = yield* gate.enqueueCommand(record).pipe(Effect.forkScoped);
      const exit = yield* ServerRuntimeStartup.runOrderedV2StartupPhases({
        awaitTrialCommit: Effect.fail(failure),
        importLegacyShells: record,
        recover: record,
        recoverCodexFailover: record,
        recoverSelfSettlements: record,
        recoverDelegatedTasks: record,
        recoverRemoteTaskQuestions: record,
        recoverPlannedUpdateQueues: record,
        startEffectWorker: record,
        autoBootstrap: record,
      }).pipe(
        Effect.tapError((error) => gate.failCommandReady(error)),
        Effect.exit,
      );
      assert.isTrue(Exit.isFailure(exit));
      assert.equal(yield* Effect.flip(Fiber.join(queued)), failure);
      assert.deepEqual(yield* Ref.get(calls), []);
    }),
  ),
);

it.effect(
  "pre-activation native trial shutdown preserves continuation rows and cleans local sessions",
  () =>
    Effect.gen(function* () {
      const continuationRows = yield* Ref.make(["paired-continuation"]);
      const localCleanup = yield* Ref.make(false);
      yield* ServerRuntimeStartup.runRuntimeShutdown({
        continuationWritesAllowed: false,
        prepareForShutdown: Ref.set(continuationRows, ["rewritten"]),
        shutdownSessions: Ref.set(localCleanup, true),
        reconcile: Ref.set(continuationRows, []),
      });
      assert.deepEqual(yield* Ref.get(continuationRows), ["paired-continuation"]);
      assert.isTrue(yield* Ref.get(localCleanup));
    }),
);

it.effect(
  "ordinary and activated runtime shutdown preserves preparation, cleanup and reconciliation order",
  () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make<ReadonlyArray<string>>([]);
      const record = (label: string) => Ref.update(calls, (current) => [...current, label]);
      yield* ServerRuntimeStartup.runRuntimeShutdown({
        continuationWritesAllowed: true,
        prepareForShutdown: record("prepare"),
        shutdownSessions: record("cleanup"),
        reconcile: record("reconcile"),
      });
      assert.deepEqual(yield* Ref.get(calls), ["prepare", "cleanup", "reconcile"]);
    }),
);

it.effect.each([
  "trial",
  "legacy",
  "provider",
  "failover",
  "self-settlements",
  "delegated",
  "remote-questions",
  "planned-queues",
] as const)("does not start workers or bootstrap when %s recovery fails", (failedPhase) =>
  Effect.gen(function* () {
    const phases: string[] = [];
    const phase = (name: string) =>
      Effect.sync(() => {
        phases.push(name);
      }).pipe(Effect.andThen(name === failedPhase ? Effect.fail(failedPhase) : Effect.void));
    const result = yield* ServerRuntimeStartup.runOrderedV2StartupPhases({
      awaitTrialCommit: phase("trial"),
      importLegacyShells: phase("legacy"),
      recover: phase("provider"),
      recoverCodexFailover: phase("failover"),
      recoverSelfSettlements: phase("self-settlements"),
      recoverDelegatedTasks: phase("delegated"),
      recoverRemoteTaskQuestions: phase("remote-questions"),
      recoverPlannedUpdateQueues: phase("planned-queues"),
      startEffectWorker: phase("worker"),
      autoBootstrap: phase("bootstrap"),
    }).pipe(Effect.result);
    assert.equal(result._tag, "Failure");
    assert.deepEqual(
      phases,
      [
        "trial",
        "legacy",
        "provider",
        "failover",
        "self-settlements",
        "delegated",
        "remote-questions",
        "planned-queues",
      ].slice(
        0,
        [
          "trial",
          "legacy",
          "provider",
          "failover",
          "self-settlements",
          "delegated",
          "remote-questions",
          "planned-queues",
        ].indexOf(failedPhase) + 1,
      ),
    );
  }),
);
