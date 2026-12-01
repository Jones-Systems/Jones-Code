import * as ThreadMetadataReads from "./jones/orchestration/threadMetadataReads.ts";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  DEFAULT_SERVER_SETTINGS,
  ThreadId,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  CommandId,
  EnvironmentId,
  type ServerLifecycleStreamEvent,
} from "@t3tools/contracts";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as Background from "./background/BackgroundPolicy.ts";

import * as ServerConfig from "./config.ts";
import { resolveServerParallelismProfile } from "./jones/serverParallelism/config.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServiceLauncherClient from "./cloud/serviceLauncherClient.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as Keybindings from "./keybindings.ts";
import * as EffectWorker from "./orchestration-v2/EffectWorker.ts";
import * as EffectOutbox from "./orchestration-v2/EffectOutbox.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as SupersededTerminalTrace from "./jones/orchestration/SupersededTerminalTrace.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as LegacyV1ThreadImporter from "./orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import { unusedCorePorts } from "./jones/testing/UnusedCorePorts.testkit.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProviderRuntimeRecovery from "./orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ThreadLaunch from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as AgentAwarenessRelay from "./relay/AgentAwarenessRelay.ts";
import { ServerActivation } from "./serverActivation.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";

it.effect.each([
  "disabled-codex",
  "disabled-default",
  "launch-failure",
  "project-failure",
  "project-refused",
  "existing-root",
  "subagent-only",
  "count-failure",
] as const)("keeps bootstrap launch failures separate from project failures: %s", (scenario) =>
  Effect.scoped(
    Effect.gen(function* () {
      const projectId = ProjectId.make("bootstrap-project");
      const instanceId = ProviderInstanceId.make(
        scenario === "disabled-default" ? "custom" : "codex",
      );
      const events: ServerLifecycleStreamEvent[] = [];
      const heartbeat = yield* Deferred.make<{ threadCount: number; projectCount: number }>();
      const existingId = ThreadId.make("bootstrap-existing-root");
      const subagentId = ThreadId.make("bootstrap-subagent");
      const queries: ThreadMetadataReads.ThreadMetadataQuery[] = [];
      const metadataDefaults: Omit<ThreadMetadataReads.ThreadMetadata, "id" | "lineage"> = {
        projectId,
        branch: null,
        worktreePath: null,
        pullRequests: [],
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        createdAt: DateTime.makeUnsafe("2026-10-01T00:00:00Z"),
        updatedAt: DateTime.makeUnsafe("2026-10-01T00:00:00Z"),
        pinnedAt: null,
        pinOrderKey: null,
        deletedAt: null,
        runtimeMode: "full-access",
        interactionMode: "default",
      };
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
          list: (query = {}) =>
            Effect.sync(() => {
              queries.push(query);
              return {
                snapshotSequence: 0,
                threads:
                  scenario === "existing-root" || scenario === "subagent-only"
                    ? [
                        {
                          ...metadataDefaults,
                          id: subagentId,
                          lineage: {
                            parentThreadId: existingId,
                            rootThreadId: existingId,
                            relationshipToParent: "subagent" as const,
                          },
                        },
                        ...(scenario === "existing-root"
                          ? [
                              {
                                ...metadataDefaults,
                                id: existingId,
                                lineage: {
                                  parentThreadId: null,
                                  rootThreadId: existingId,
                                  relationshipToParent: null,
                                },
                              },
                            ]
                          : []),
                      ]
                    : [],
              };
            }),
        }),
        NodeCrypto.layer,
        Path.layer,
        Layer.succeed(SqlClient.SqlClient, sql),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
        Layer.mock(EventSink.EventSinkV2)({
          supersededTerminalTrace: SupersededTerminalTrace.make(),
        }),
        Layer.mock(EffectOutbox.EffectOutboxV2)({}),
        Layer.mock(ServerConfig.ServerConfig)({
          ...(yield* ServerConfig.deriveServerPaths("/bootstrap-project", undefined).pipe(
            Effect.provide(Path.layer),
          )),
          baseDir: "/bootstrap-project",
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
          cwd: "/bootstrap-project",
          host: "localhost",
          port: 3773,
          devUrl: undefined,
          noBrowser: true,
          startupPresentation: "browser",
          autoBootstrapProjectFromCwd: true,
        }),
        Layer.mock(Keybindings.Keybindings)({ start: Effect.void }),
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
          recoverRemoteTaskQuestions: Effect.void,
          recoverPlannedUpdateQueues: Effect.void,
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ shutdown: Effect.void }),
        Layer.mock(AgentAwarenessRelay.AgentAwarenessRelay)({ start: () => Effect.void }),
        Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({ runOnce: () => Effect.never }),
        Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({
          publish: (event) =>
            Effect.sync(() => {
              const published = { ...event, sequence: events.length + 1 };
              events.push(published);
              return published;
            }),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          start: Effect.void,
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            defaultModelSelection:
              scenario === "disabled-default" ? { instanceId, model: "custom-model" } : null,
            providerInstances: {
              [instanceId]: {
                driver: ProviderDriverKind.make("codex"),
                enabled: false,
                config: {},
              },
            },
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
                      workspaceRoot: "/bootstrap-project",
                      repositoryIdentity: null,
                      faviconPath: null,
                      scripts: [],
                      createdAt: "2026-01-01T00:00:00Z",
                      updatedAt: "2026-01-01T00:00:00Z",
                      deletedAt: null,
                      defaultModelSelection:
                        scenario === "disabled-default"
                          ? { instanceId, model: "custom-model" }
                          : null,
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
        Layer.mock(AnalyticsService.AnalyticsService)({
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
      yield* Effect.gen(function* () {
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        yield* startup.markHttpListening(
          NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
        );
        const ready = yield* Effect.exit(startup.awaitCommandReady);
        assert.equal(Exit.isSuccess(ready), scenario !== "project-failure");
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
          }
        }
        if (scenario !== "project-failure" && scenario !== "project-refused") {
          assert.deepEqual(queries, [{ projectId, location: "active" }]);
          assert.equal(launchCalls, scenario === "existing-root" ? 0 : 1);
          const counts = yield* Deferred.await(heartbeat);
          assert.deepEqual(counts, {
            threadCount: scenario === "count-failure" ? 0 : 7,
            projectCount: 0,
          });
        }
      }).pipe(
        Effect.provide(ServerRuntimeStartup.layerWithOptions().pipe(Layer.provide(dependencies))),
        Effect.provideService(ServerActivation, Effect.void),
      );
    }),
  ).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("interrupts the effect worker when awareness relay startup fails", () =>
  Effect.gen(function* () {
    const workerInterrupted = yield* Ref.make(false);
    const workerFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);

    const exit = yield* ServerRuntimeStartup.startEffectWorkerWithRelay({
      runWorker: Effect.never.pipe(Effect.ensuring(Ref.set(workerInterrupted, true))),
      startRelay: Effect.yieldNow.pipe(
        Effect.andThen(Effect.die("awareness relay startup failed")),
      ),
      workerFiberRef,
    }).pipe(Effect.exit);

    assert.isTrue(Exit.isFailure(exit));
    assert.isTrue(yield* Ref.get(workerInterrupted));
    assert.isNull(yield* Ref.get(workerFiberRef));
  }),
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

it.effect("enqueueCommand fails queued work when readiness fails", () =>
  Effect.gen(function* () {
    const commandGate = yield* ServerRuntimeStartup.makeCommandGate;
    const failure = yield* Deferred.make<void, never>();

    const queuedCommandFiber = yield* commandGate
      .enqueueCommand(Deferred.await(failure).pipe(Effect.as("should-not-run")))
      .pipe(Effect.forkScoped);

    yield* commandGate.failCommandReady(
      new ServerRuntimeStartup.ServerRuntimeStartupError({
        mode: "web",
        host: "127.0.0.1",
        port: 3773,
        cause: new Error("test startup failure"),
      }),
    );

    const error = yield* Effect.flip(Fiber.join(queuedCommandFiber));
    assert.equal(error.message, "Server runtime startup failed before command readiness.");
  }),
);

it.effect("automatic pull only updates enabled, behind, clean default-branch checkouts", () =>
  Effect.gen(function* () {
    const pulled: string[] = [];
    const workingTreeReads: string[] = [];
    const facts = (cwd: string) => ({
      isRepo: true,
      isDefaultBranch: cwd !== "/feature",
      hasUpstream: true,
      aheadCount: cwd === "/ahead" ? 1 : 0,
      behindCount: cwd === "/current" ? 0 : 1,
    });
    const git = {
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
          return { ...facts(cwd), hasWorkingTreeChanges: cwd === "/dirty" } as never;
        }),
      pullCurrentBranch: (cwd: string) =>
        Effect.sync(() => {
          pulled.push(cwd);
          return {
            status: "pulled" as const,
            refName: "main",
            upstreamRef: "origin/main",
          };
        }),
    } as unknown as GitVcsDriver.GitVcsDriver["Service"];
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
        project("/disabled"),
      ],
      overrides({
        "/clean": true,
        "/current": true,
        "/dirty": true,
        "/ahead": true,
        "/feature": true,
        "/disabled": false,
      }),
    ).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git));

    assert.deepStrictEqual(pulled, ["/clean"]);
    assert.deepStrictEqual(workingTreeReads, ["/clean", "/dirty"]);

    pulled.length = 0;
    yield* ServerRuntimeStartup.autoPullProjects(
      [project("/inherited"), project("/opted-out"), project("/dirty")],
      { ...overrides({ "/opted-out": false }), defaultAutoPull: true },
    ).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git));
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
