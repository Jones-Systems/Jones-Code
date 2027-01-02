/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases in this upstream suite were written with service mocks before this rule */
import * as RuntimeStop from "../src/jones/runtime/RuntimeStop.ts";
import * as AuthSessions from "../src/persistence/AuthSessions.ts";
import * as RestartPreparation from "../src/jones/orchestration/RestartPreparation.ts";
import * as ControlAdmission from "../src/jones/orchestration/ControlAdmission.ts";
import * as NativeStartAdmission from "../src/jones/nativeCreation/NativeStartAdmission.ts";
import * as StartRefusals from "../src/jones/startRefusal/Store.ts";
import * as StartRefusalProbe from "../src/jones/startRefusal/Probe.ts";
import * as GoalContinuityRuntime from "../src/jones/goals/continuity/RuntimeIntegration.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import type * as CheckoutIntent from "../src/jones/ordinaryCheckout/CheckoutIntent.ts";
import * as RecoveryStartDenial from "../src/jones/provider/RecoveryStartDenial.ts";
import type { PreparedStartCheckout } from "../src/jones/workspaceLifecycle/PreparedStartCheckout.ts";
import * as RuntimeLayer from "../src/orchestration-v2/runtimeLayer.ts";
import { resolveServerParallelismProfile } from "../src/jones/serverParallelism/config.ts";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderThread,
  ProviderReplayTranscript,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ResponseStreamingMode } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Migrator from "effect/sql/Migrator";
import type * as SqlError from "effect/sql/SqlError";

import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as CheckpointStore from "../src/checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../src/config.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import * as ThreadManagementService from "../src/orchestration-v2/ThreadManagementService.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as McpSessionRegistryTestkit from "../src/mcp/McpSessionRegistry.testkit.ts";
import type * as McpSessionRegistry from "../src/mcp/McpSessionRegistry.ts";
import * as VcsDriverRegistry from "../src/vcs/VcsDriverRegistry.ts";
import * as GitVcsDriver from "../src/vcs/GitVcsDriver.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";
import * as AgentPullRequestEnds from "../src/orchestration-v2/AgentPullRequestEnds.ts";
import * as CheckpointCaptureService from "../src/orchestration-v2/CheckpointCaptureService.ts";
import * as CheckpointService from "../src/orchestration-v2/CheckpointService.ts";
import * as CheckpointRollbackService from "../src/orchestration-v2/CheckpointRollbackService.ts";
import * as CommandPolicy from "../src/orchestration-v2/CommandPolicy.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as ContextHandoffService from "../src/orchestration-v2/ContextHandoffService.ts";
import * as DelegateLaunches from "../src/orchestration-v2/DelegateLaunches.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectionMaintenance from "../src/orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderAuthService from "../src/provider/ProviderAuthService.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderContinuationService from "../src/orchestration-v2/ProviderContinuationService.ts";
import * as ProviderEventIngestor from "../src/orchestration-v2/ProviderEventIngestor.ts";
import * as ProviderInstallationGate from "../src/provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../src/provider/ProviderInstanceRegistry.ts";
import * as ProviderRuntimeRecoveryService from "../src/orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "../src/orchestration-v2/ProviderSessionManager.ts";
import * as CommandOutputHub from "../src/orchestration-v2/CommandOutputHub.ts";
import * as CommandOutputRecorder from "./CommandOutputRecorder.ts";
import * as ProviderSwitchService from "../src/orchestration-v2/ProviderSwitchService.ts";
import * as ProviderTurnControlService from "../src/orchestration-v2/ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "../src/orchestration-v2/ProviderTurnStartService.ts";
import * as ProviderTurnStartServiceTestkit from "../src/jones/orchestration/ProviderTurnStart.testkit.ts";
import * as McpAppModelContext from "../src/mcpApps/McpAppModelContext.ts";
import * as PreviewAgentActivity from "../src/preview/PreviewAgentActivity.ts";
import * as RunExecutionService from "../src/orchestration-v2/RunExecutionService.ts";
import * as RunFinalizationService from "../src/orchestration-v2/RunFinalizationService.ts";
import * as ThreadTitleRegenerationService from "../src/orchestration-v2/ThreadTitleRegenerationService.ts";
import * as RuntimePolicy from "../src/orchestration-v2/RuntimePolicy.ts";
import * as BackgroundCompactionService from "../src/orchestration-v2/BackgroundCompactionService.ts";
import * as WorkspaceFolders from "../src/workspace/WorkspaceFolders.ts";
import * as TaskFolderStore from "../src/workspace/TaskFolderStore.ts";
import * as TurnItemPositionStore from "../src/orchestration-v2/TurnItemPositionStore.ts";
import * as RuntimeRequestService from "../src/orchestration-v2/RuntimeRequestService.ts";
import * as ThreadCommandExecutor from "../src/orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadForkService from "../src/orchestration-v2/ThreadForkService.ts";
import { ThreadWorktreeRestore } from "../src/workspace/restoreMissingWorktree.ts";
import {
  runOrchestratorV2Scenario,
  type OrchestratorV2ScenarioStepError,
  type OrchestratorScenario,
  type OrchestratorV2ScenarioResult,
} from "./OrchestratorScenario.ts";
import {
  makeProviderReplayGate,
  type ProviderReplayGate,
} from "@t3tools/provider-testing/replayGate";

// Upstream's allocator draws ids from SecureRandom.
const layerIdAllocatorWithRandom = IdAllocator.layer.pipe(
  Layer.provide(NodeCrypto.layerSecureRandom),
);

interface ReplayWriter {
  readonly binding: ProviderRuntimeBinding;
  readonly pending: Set<Fiber.Fiber<void, ProviderAdapter.ProviderAdapterError>>;
  retirement?: Deferred.Deferred<ProviderAdapter.RuntimeRetirementReceipt>;
}

const sameReplayBinding = Schema.toEquivalence(ProviderRuntimeBinding);

/** Let an in-memory adapter load synthetic native threads through the managed binding boundary. */
export const withReplayThreadPublication = Effect.fn(
  "ProviderReplayHarness.withReplayThreadPublication",
)(function* (
  input: ProviderAdapter.ProviderAdapterOpenSessionInput,
  runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
) {
  const lifecycle = input.runtimeLifecycle;
  if (lifecycle === undefined) {
    return yield* Effect.die("The replay adapter requires a managed runtime lifecycle.");
  }
  const runtimeGeneration = yield* lifecycle.reserve(input.threadId);
  yield* Effect.addFinalizer(() => lifecycle.abandon(runtimeGeneration).pipe(Effect.orDie));
  const ownsRetirement = runtime.retireThreadForTransfer === undefined;
  const writers = new Map<ReplayWriter["binding"]["providerThreadId"], ReplayWriter>();
  const producerStopped = yield* Deferred.make<void>();
  let producerStopping = false;
  const bindingError = (detail: string) =>
    new ProviderAdapter.ProviderRuntimeBindingError({ driver: runtime.driver, detail });
  const getWriter = (providerThread: OrchestrationV2ProviderThread) => {
    const writer = writers.get(providerThread.id);
    const binding = ProviderAdapter.runtimeBinding(providerThread, runtimeGeneration);
    return writer !== undefined &&
      binding !== undefined &&
      providerThread.runtimeIdentity?.runtimeGeneration === runtimeGeneration &&
      sameReplayBinding(writer.binding, binding)
      ? writer
      : undefined;
  };
  const admit = (threadId: ThreadId) =>
    Effect.suspend(() =>
      producerStopping
        ? bindingError("The synthetic producer has stopped.")
        : lifecycle.admit({ runtimeGeneration, threadId }),
    );
  const publish = (providerThread: OrchestrationV2ProviderThread, selection: ModelSelection) =>
    lifecycle
      .bind({
        providerThread,
        runtimeGeneration,
        requested: ProviderAdapter.requestedRuntimeIdentity(selection, runtime.driver),
        observed: ProviderAdapter.unobservedRuntimeIdentity(),
      })
      .pipe(
        Effect.tap((thread) =>
          Effect.sync(() => {
            if (!ownsRetirement) return;
            const binding = ProviderAdapter.runtimeBinding(thread, runtimeGeneration);
            if (binding !== undefined && getWriter(thread) === undefined) {
              writers.set(thread.id, {
                binding,
                pending: new Set(),
              });
            }
          }),
        ),
      );
  const withWriter = (
    thread: OrchestrationV2ProviderThread,
    action: Effect.Effect<void, ProviderAdapter.ProviderAdapterError>,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const writer = getWriter(thread);
        if (producerStopping || writer === undefined || writer.retirement !== undefined)
          return yield* bindingError("The synthetic writer is no longer attached.");
        const ready = Deferred.makeUnsafe<void>();
        const operation = yield* Effect.forkChild(
          Deferred.await(ready).pipe(Effect.andThen(action), Effect.interruptible),
        );
        writer.pending.add(operation);
        return yield* Effect.gen(function* () {
          if (writer.retirement === undefined) yield* Deferred.succeed(ready, undefined);
          else yield* Fiber.interrupt(operation);
          const result = yield* restore(Fiber.await(operation));
          if (
            writer.retirement !== undefined &&
            Exit.isFailure(result) &&
            Cause.hasInterruptsOnly(result.cause)
          )
            return;
          return yield* result;
        }).pipe(
          Effect.ensuring(
            Fiber.interrupt(operation).pipe(
              Effect.andThen(Effect.sync(() => writer.pending.delete(operation))),
            ),
          ),
        );
      }),
    );
  const retireThreadForTransfer: NonNullable<
    ProviderAdapter.ProviderAdapterSessionRuntime["retireThreadForTransfer"]
  > = ({ providerThread, allowProducerRetirement }) =>
    Effect.gen(function* () {
      const writer = getWriter(providerThread);
      if (writer === undefined)
        return yield* bindingError("The captured synthetic writer binding changed.");
      if (writer.retirement !== undefined) return yield* Deferred.await(writer.retirement);
      const receipt = Deferred.makeUnsafe<ProviderAdapter.RuntimeRetirementReceipt>();
      writer.retirement = receipt;
      const exits =
        allowProducerRetirement &&
        !runtime.providerSession.capabilities.sessions.supportsMultipleProviderThreadsPerSession &&
        [...writers.values()].every((candidate) => candidate.retirement !== undefined);
      if (exits) producerStopping = true;
      yield* Fiber.interruptAll([...writer.pending]);
      if (exits) {
        yield* Effect.forEach(
          [...writers.values()].filter((candidate) => candidate !== writer),
          (candidate) => Deferred.await(candidate.retirement!),
          { discard: true },
        );
        yield* Deferred.succeed(producerStopped, undefined);
      }
      const result = {
        binding: writer.binding,
        evidence: exits ? "producer_exited" : "thread_closed",
      } satisfies ProviderAdapter.RuntimeRetirementReceipt;
      yield* Deferred.succeed(receipt, result);
      return result;
    }).pipe(Effect.uninterruptible);
  const stoppedEvent = Stream.unwrap(
    Effect.gen(function* () {
      if (!(yield* Deferred.isDone(producerStopped))) return Stream.empty;
      const updatedAt = yield* DateTime.now;
      return Stream.make({
        type: "provider_session.updated",
        driver: runtime.driver,
        providerSession: { ...runtime.providerSession, status: "stopped", updatedAt },
      } satisfies ProviderAdapter.ProviderAdapterEvent);
    }),
  );
  return {
    ...runtime,
    ...(ownsRetirement
      ? {
          // A stopped marker lets the manager drain an exclusive synthetic producer gracefully.
          events: runtime.events.pipe(
            Stream.interruptWhen(Deferred.await(producerStopped)),
            Stream.concat(stoppedEvent),
          ),
          retireThreadForTransfer,
          startTurn: (turn: ProviderAdapter.ProviderAdapterTurnInput) =>
            withWriter(turn.providerThread, runtime.startTurn(turn)),
          ...(runtime.resumeTurn === undefined
            ? {}
            : {
                resumeTurn: (turn: ProviderAdapter.ProviderAdapterResumeTurnInput) =>
                  withWriter(turn.providerThread, runtime.resumeTurn!(turn)),
              }),
          ...(runtime.compactThread === undefined
            ? {}
            : {
                compactThread: (turn: ProviderAdapter.ProviderAdapterTurnInput) =>
                  withWriter(turn.providerThread, runtime.compactThread!(turn)),
              }),
        }
      : {}),
    ensureThread: (load) =>
      admit(load.threadId).pipe(
        Effect.andThen(runtime.ensureThread(load)),
        Effect.flatMap((thread) =>
          publish(
            load.existingProviderThread === undefined
              ? thread
              : {
                  ...thread,
                  id: load.existingProviderThread.id,
                  ownerNodeId: load.existingProviderThread.ownerNodeId,
                  createdAt: load.existingProviderThread.createdAt,
                },
            load.modelSelection,
          ),
        ),
      ),
    resumeThread: (load) => {
      const threadId = load.threadId ?? load.providerThread.appThreadId;
      if (threadId === null) {
        return Effect.fail(
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: runtime.driver,
            detail: "The replay adapter requires an owning thread for a managed resume.",
          }),
        );
      }
      return admit(threadId).pipe(
        Effect.andThen(runtime.resumeThread(load)),
        Effect.flatMap((thread) =>
          publish(
            { ...thread, appThreadId: threadId, providerSessionId: runtime.providerSessionId },
            load.modelSelection ?? input.modelSelection,
          ),
        ),
      );
    },
  } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
});

/** A supplied database may be the real persistence open graph, including managed-open admission. */
type ReplayDatabaseError = Layer.Error<ReturnType<typeof SqlitePersistence.layerFromPath>>;
/** Replay also builds the server environment identity in its temporary state directory. */
type ReplayInfrastructureError =
  | ReplayDatabaseError
  | ServerEnvironment.ServerEnvironmentIdPersistenceError;

export function makeReplayServerConfig(
  scenario: string,
): Effect.Effect<
  ServerConfig.ServerConfig["Service"],
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path | Scope.Scope
> {
  const safeScenario = scenario.replace(/[^a-z0-9_-]+/gi, "-");
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({
      prefix: `t3-orchestration-v2-replay-${safeScenario}-`,
    });
    const stateDir = path.join(baseDir, "userdata");
    const logsDir = path.join(stateDir, "logs");
    const providerLogsDir = path.join(logsDir, "provider");
    const terminalLogsDir = path.join(logsDir, "terminals");
    const attachmentsDir = path.join(stateDir, "attachments");
    const environmentThemesDir = path.join(stateDir, "themes");
    const worktreesDir = path.join(baseDir, "worktrees");
    const providerStatusCacheDir = path.join(baseDir, "caches");

    for (const directory of [
      stateDir,
      logsDir,
      providerLogsDir,
      terminalLogsDir,
      attachmentsDir,
      environmentThemesDir,
      worktreesDir,
      providerStatusCacheDir,
    ]) {
      yield* fs.makeDirectory(directory, { recursive: true });
    }

    return {
      logLevel: "Error",
      traceMinLevel: "Info",
      traceTimingEnabled: true,
      traceBatchWindowMs: 200,
      traceMaxBytes: 10 * 1024 * 1024,
      traceMaxFiles: 10,
      otelEnvironment: OtelEnvironment.none,
      otlpTracesUrl: undefined,
      otlpMetricsUrl: undefined,
      otlpLogsUrl: undefined,
      otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
      otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
      otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
      mode: "web",
      port: 0,
      host: undefined,
      cwd: process.cwd(),
      baseDir,
      staticDir: undefined,
      devUrl: undefined,
      devAllowedOrigins: [],
      noBrowser: false,
      startupPresentation: "browser",
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
      desktopBootstrapToken: undefined,
      autoBootstrapProjectFromCwd: false,
      logWebSocketEvents: false,
      serverParallelism: resolveServerParallelismProfile(undefined),
      stateDir,
      authorityStateDir: path.join(baseDir, "native-store-authority"),
      dbPath: path.join(stateDir, "state.sqlite"),
      keybindingsConfigPath: path.join(stateDir, "keybindings.json"),
      settingsPath: path.join(stateDir, "settings.json"),
      providerStatusCacheDir,
      worktreesDir,
      worktreeCheckoutCacheDir: path.join(providerStatusCacheDir, "worktree-checkouts"),
      workflowsDir: path.join(baseDir, "workflows"),
      attachmentsDir,
      browserArtifactsDir: path.join(stateDir, "browser-artifacts"),
      environmentThemesDir,
      logsDir,
      serverLogPath: path.join(logsDir, "server.log"),
      serverTracePath: path.join(logsDir, "server.trace.ndjson"),
      providerLogsDir,
      providerEventLogPath: path.join(providerLogsDir, "events.log"),
      terminalLogsDir,
      anonymousIdPath: path.join(stateDir, "anonymous-id"),
      environmentIdPath: path.join(stateDir, "environment-id"),
      serverRuntimeStatePath: path.join(stateDir, "server-runtime.json"),
      secretsDir: path.join(stateDir, "secrets"),
    };
  });
}

export interface OrchestratorV2ProviderReplayScenario<
  Transcript extends ProviderReplayTranscript = ProviderReplayTranscript,
> extends OrchestratorScenario {
  readonly transcript: Transcript;
  readonly runtimePolicyOverride?: RuntimePolicy.RuntimePolicyV2Override;
}

export interface OrchestratorV2ProviderReplayHarness<
  Transcript extends ProviderReplayTranscript = ProviderReplayTranscript,
  Error = never,
> {
  readonly driver: ProviderDriverKind;
  readonly decodeTranscript: (
    transcript: ProviderReplayTranscript,
  ) => Effect.Effect<Transcript, Error>;
  readonly makeProviderAdapterRegistryLayer: (
    transcript: Transcript,
    options?: { readonly replayGate?: ProviderReplayGate },
  ) => Layer.Layer<
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    Error,
    // An adapter records starts into the harness's one admission, as in the runtime.
    McpProviderSessions.McpProviderSessions | ControlAdmission.ControlAdmission
  >;
}

export function runOrchestratorV2ProviderReplayScenario<
  Transcript extends ProviderReplayTranscript,
  Error,
>(
  scenario: OrchestratorV2ProviderReplayScenario<Transcript>,
  harness: OrchestratorV2ProviderReplayHarness<Transcript, Error>,
  options: ProviderReplayLayerOptions = {},
): Effect.Effect<
  OrchestratorV2ScenarioResult,
  | Orchestrator.OrchestratorV2Error
  | OrchestratorV2ScenarioStepError
  | Error
  | ReplayInfrastructureError,
  never
> {
  const replayGate = makeProviderReplayGate(
    scenario.steps?.flatMap((step) =>
      step.type === "release_replay_gate" || step.type === "release_replay_gate_after_waiting"
        ? [step.label]
        : [],
    ) ?? [],
  );
  const layer = layerProviderReplay(scenario, harness, {
    ...options,
    replayGate,
  });

  return Effect.gen(function* () {
    const result = yield* runOrchestratorV2Scenario(scenario, { replayGate });
    const recorder = yield* CommandOutputRecorder.CommandOutputRecorder;
    return { ...result, commandOutput: yield* recorder.snapshot };
  }).pipe(Effect.provide(layer));
}

export function layerProviderReplay<Transcript extends ProviderReplayTranscript, Error>(
  scenario: OrchestratorV2ProviderReplayScenario<Transcript>,
  harness: OrchestratorV2ProviderReplayHarness<Transcript, Error>,
  options: ProviderReplayLayerOptions & { readonly replayGate?: ProviderReplayGate } = {},
): Layer.Layer<
  | Orchestrator.OrchestratorV2
  | EffectWorker.OrchestrationEffectWorkerV2
  | EffectWorker.OrchestrationEffectExecutorV2
  | EffectOutbox.EffectOutboxV2
  | EventSink.EventSinkV2
  | EventStore.EventStoreV2
  | CommandOutputRecorder.CommandOutputRecorder
  | ProviderSessionManager.ProviderSessionManagerV2,
  Error | ReplayInfrastructureError
> {
  const layerRegistry = harness.makeProviderAdapterRegistryLayer(
    scenario.transcript,
    options.replayGate === undefined ? {} : { replayGate: options.replayGate },
  );
  return layerWithRegistry(scenario, layerRegistry, options);
}

export function layerWithRegistry<Error>(
  ...args: Parameters<typeof layerWithRegistryAndServices<Error>>
): Layer.Layer<
  | Orchestrator.OrchestratorV2
  | EffectWorker.OrchestrationEffectWorkerV2
  | EffectWorker.OrchestrationEffectExecutorV2
  | EffectOutbox.EffectOutboxV2
  | EventSink.EventSinkV2
  | EventStore.EventStoreV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | CommandOutputRecorder.CommandOutputRecorder
  | CommandOutputHub.CommandOutputHub
  | ThreadCommandExecutor.ThreadCommandExecutor
  | PreviewAgentActivity.PreviewAgentActivity
  | ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService
  | ProjectionStore.ProjectionStoreV2
  | ThreadManagementService.ThreadManagementService
  | ServerSettings.ServerSettingsService
  | SqlClient.SqlClient
  | CommandReceiptStore.CommandReceiptStoreV2
  | ProjectionMaintenance.ProjectionMaintenanceV2
  | RestartPreparation.RestartPreparation
  | RuntimePolicy.RuntimePolicyV2
  | ThreadTitleRegenerationService.ThreadTitleRegenerationService
  | BackgroundCompactionService.BackgroundCompactions
  | AgentPullRequestEnds.AgentPullRequestEnds,
  Error | ReplayInfrastructureError
> {
  // Narrow the runtime context too: leaked mocks override consumers' real services.
  // Upstream tests read the real projection store from the replay runtime.
  return Layer.mergeAll(
    Layer.effect(Orchestrator.OrchestratorV2, Orchestrator.OrchestratorV2),
    Layer.effect(ProjectionStore.ProjectionStoreV2, ProjectionStore.ProjectionStoreV2),
    Layer.effect(
      EffectWorker.OrchestrationEffectWorkerV2,
      EffectWorker.OrchestrationEffectWorkerV2,
    ),
    Layer.effect(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2,
    ),
    Layer.effect(EffectOutbox.EffectOutboxV2, EffectOutbox.EffectOutboxV2),
    Layer.effect(EventSink.EventSinkV2, EventSink.EventSinkV2),
    Layer.effect(EventStore.EventStoreV2, EventStore.EventStoreV2),
    Layer.effect(
      ProviderSessionManager.ProviderSessionManagerV2,
      ProviderSessionManager.ProviderSessionManagerV2,
    ),
    Layer.effect(
      CommandOutputRecorder.CommandOutputRecorder,
      CommandOutputRecorder.CommandOutputRecorder,
    ),
    // Upstream thread management reads live command output from the recorder's hub.
    Layer.effect(CommandOutputHub.CommandOutputHub, CommandOutputHub.CommandOutputHub),
    Layer.effect(
      ThreadCommandExecutor.ThreadCommandExecutor,
      ThreadCommandExecutor.ThreadCommandExecutor,
    ),
    Layer.effect(
      PreviewAgentActivity.PreviewAgentActivity,
      PreviewAgentActivity.PreviewAgentActivity,
    ),
    Layer.effect(
      ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService,
      ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService,
    ),
    // Real harness services upstream suites read; thread management follows
    // `useProductionThreadManagement` like the executor does.
    Layer.effect(
      ThreadManagementService.ThreadManagementService,
      ThreadManagementService.ThreadManagementService,
    ),
    Layer.effect(ServerSettings.ServerSettingsService, ServerSettings.ServerSettingsService),
    Layer.effect(SqlClient.SqlClient, SqlClient.SqlClient),
    Layer.effect(
      CommandReceiptStore.CommandReceiptStoreV2,
      CommandReceiptStore.CommandReceiptStoreV2,
    ),
    Layer.effect(
      ProjectionMaintenance.ProjectionMaintenanceV2,
      ProjectionMaintenance.ProjectionMaintenanceV2,
    ),
    Layer.effect(RestartPreparation.RestartPreparation, RestartPreparation.RestartPreparation),
    Layer.effect(RuntimePolicy.RuntimePolicyV2, RuntimePolicy.RuntimePolicyV2),
    Layer.effect(
      ThreadTitleRegenerationService.ThreadTitleRegenerationService,
      ThreadTitleRegenerationService.ThreadTitleRegenerationService,
    ),
    Layer.effect(
      BackgroundCompactionService.BackgroundCompactions,
      BackgroundCompactionService.BackgroundCompactions,
    ),
    Layer.effect(
      AgentPullRequestEnds.AgentPullRequestEnds,
      AgentPullRequestEnds.AgentPullRequestEnds,
    ),
  ).pipe(Layer.provide(layerWithRegistryAndServices(...args)));
}

/** Exposes domain services for registered-tool tests without leaking workspace mocks. */
/**
 * Jones keeps its own replay graph; the upstream fields at the end map onto it so upstream
 * stories and fixtures build against the same harness.
 */
export interface ProviderReplayLayerOptions {
  readonly eventStoreLayer?: Layer.Layer<EventStore.EventStoreV2, never, SqlClient.SqlClient>;
  readonly checkoutIntentLayer?: Layer.Layer<
    CheckoutIntent.CheckoutIntent,
    Migrator.MigrationError | PlatformError.PlatformError | SqlError.SqlError
  >;
  readonly serverConfigLayer?: Layer.Layer<ServerConfig.ServerConfig>;
  readonly databaseLayer?: Layer.Layer<SqlClient.SqlClient, ReplayDatabaseError>;
  readonly runEffectWorker?: boolean;
  readonly useProductionThreadManagement?: boolean;
  readonly idleTimeoutMs?: number;
  readonly mcpSessionRegistryLayer?: Layer.Layer<McpSessionRegistry.McpSessionRegistry>;
  readonly startRefusalProbeLayer?: Layer.Layer<StartRefusalProbe.Probe> | false;
  readonly restartPreparationLayer?: Layer.Layer<RestartPreparation.RestartPreparation>;
  readonly isMcpCallerAttached?: ProviderSessionManager.ProviderSessionManagerV2["Service"]["isMcpCallerAttached"];
  readonly continuationRequestsLayer?: Layer.Layer<never>;
  readonly startAdmissionLayer?: Layer.Layer<ControlAdmission.ControlAdmission>;
  readonly configureMcp?: boolean;
  readonly beforeEffectExecution?: (
    effect: EffectOutbox.OrchestrationEffectV2,
  ) => Effect.Effect<void>;
  readonly onSessionDetached?: (
    input: Parameters<ProviderSessionManager.ProviderSessionManagerV2["Service"]["detach"]>[0],
  ) => Effect.Effect<void>;
  readonly runContinuationWorker?: boolean;
  readonly recoverOnStartup?: boolean;
  readonly continueThreadsAfterServerUpdate?: boolean;
  /** Lets a test hold a projection read open to order concurrent dispatches. */
  readonly wrapProjectionStore?: (
    store: ProjectionStore.ProjectionStoreV2Shape,
  ) => ProjectionStore.ProjectionStoreV2Shape;
  readonly wrapEventSink?: (sink: EventSink.EventSinkV2Shape) => EventSink.EventSinkV2Shape;
  readonly preparedStartCheckoutLayer?: Layer.Layer<
    PreparedStartCheckout,
    ReplayInfrastructureError
  >;
  readonly managedPolicy?: ManagedPolicyDocument;
  /** The instances the ingestor reads snapshots from, such as an endpoint behind a hub. */
  readonly providerInstances?: Partial<
    ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]
  >;
  readonly threadGroupsEnabled?: boolean;
  readonly responseStreamingMode?: ResponseStreamingMode;
  /** Server settings over the harness defaults, such as to enable a provider instance. */
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  /** Upstream's name for `continuationRequestsLayer`. */
  readonly continuationRequests?: Layer.Layer<never>;
}

export const enabledInstanceSettings = (variant: {
  readonly driver: ProviderDriverKind;
  readonly modelSelection: { readonly instanceId: ProviderInstanceId };
}) => ({
  providerInstances: {
    [variant.modelSelection.instanceId]: { driver: variant.driver, enabled: true },
  },
});

export function layerWithRegistryAndServices<Error>(
  scenario: Pick<OrchestratorV2ProviderReplayScenario, "name" | "runtimePolicyOverride">,
  registryLayer: Layer.Layer<
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    Error,
    // An adapter records starts into the harness's one admission, as in the runtime.
    McpProviderSessions.McpProviderSessions | ControlAdmission.ControlAdmission
  >,
  options: ProviderReplayLayerOptions = {},
): Layer.Layer<
  | RuntimeStop.CurrentRuntimeStop
  | AuthSessions.AuthSessionRepository
  | ProjectionStore.ProjectionStoreV2
  | ProviderSwitchService.ProviderSwitchServiceV2
  | ProviderTurnStartService.ProviderTurnStartServiceV2
  | ServerSettings.ServerSettingsService
  | SqlClient.SqlClient
  | ThreadManagementService.ThreadManagementService
  | EffectWorker.OrchestrationEffectExecutorV2
  | Orchestrator.OrchestratorV2
  | EffectOutbox.EffectOutboxV2
  | EffectWorker.OrchestrationEffectWorkerV2
  | EventSink.EventSinkV2
  | EventStore.EventStoreV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | CommandOutputRecorder.CommandOutputRecorder
  | CommandOutputHub.CommandOutputHub
  | ThreadCommandExecutor.ThreadCommandExecutor
  | PreviewAgentActivity.PreviewAgentActivity
  | ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService
  | CommandReceiptStore.CommandReceiptStoreV2
  | ProjectionMaintenance.ProjectionMaintenanceV2
  | RestartPreparation.RestartPreparation
  | RuntimePolicy.RuntimePolicyV2
  | ThreadTitleRegenerationService.ThreadTitleRegenerationService
  | BackgroundCompactionService.BackgroundCompactions
  | AgentPullRequestEnds.AgentPullRequestEnds,
  Error | ReplayInfrastructureError
> {
  const layerServerConfig =
    options.serverConfigLayer ??
    Layer.effect(
      ServerConfig.ServerConfig,
      makeReplayServerConfig(scenario.name).pipe(Effect.orDie),
    ).pipe(Layer.provide(NodeServices.layer));
  // A thread without a worktree would otherwise fall back to process.cwd(), so checkpoints
  // would run git against the checkout running the tests and race its other users.
  const layerScenarioWorkspacePolicy = Layer.effect(
    RuntimePolicy.RuntimePolicyV2,
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace(
        scenario.name.replace(/[^a-z0-9_-]+/gi, "-"),
      ).pipe(Effect.orDie);
      return {
        resolve: (input) =>
          Effect.succeed({
            runtimeMode: input.thread.runtimeMode,
            interactionMode: input.thread.interactionMode,
            cwd: input.thread.worktreePath ?? workspace,
          }),
      };
    }),
  );
  const layerRuntimeBase =
    scenario.runtimePolicyOverride === undefined
      ? layerScenarioWorkspacePolicy
      : RuntimePolicy.layerWithOverride(scenario.runtimePolicyOverride).pipe(
          Layer.provide(layerScenarioWorkspacePolicy),
        );
  const layerDatabase = options.databaseLayer ?? SqlitePersistence.layerMemory;
  // Share one continuation queue across adapters, orchestrator, and worker through layer memoization.
  const layerContinuationRequests =
    options.continuationRequestsLayer ??
    options.continuationRequests ??
    (options.runContinuationWorker === true ? ProviderContinuationRequests.layer : Layer.empty);
  const layerServerSettings = Layer.unwrap(
    Effect.map(ManagedPolicy.fromDocument("/test/policy.json", options.managedPolicy), (policy) =>
      ServerSettings.layerTest(
        {
          // Replays were recorded without prompt suggestions, which ask the provider for more.
          promptSuggestionsEnabled: false,
          responseStreamingMode: options.responseStreamingMode ?? "turn",
          ...(options.continueThreadsAfterServerUpdate === undefined
            ? {}
            : { continueThreadsAfterServerUpdate: options.continueThreadsAfterServerUpdate }),
          ...(options.threadGroupsEnabled === undefined
            ? {}
            : { threadGroupsEnabled: options.threadGroupsEnabled }),
          ...options.settings,
        },
        policy.summary,
      ),
    ),
  ).pipe(Layer.orDie);
  const layerEffectOutboxProvided = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
  const wrapProjectionStore = options.wrapProjectionStore;
  const layerProjectionStore =
    wrapProjectionStore === undefined
      ? ProjectionStore.layer
      : Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.gen(function* () {
            return wrapProjectionStore(yield* ProjectionStore.ProjectionStoreV2);
          }),
        ).pipe(Layer.provide(ProjectionStore.layer));
  const layerStores = Layer.mergeAll(
    options.eventStoreLayer ?? EventStore.layer,
    layerProjectionStore,
    ProjectStore.layer,
    AuthSessions.layer,
    CommandReceiptStore.layer,
    layerEffectOutboxProvided,
    TurnItemPositionStore.layer,
  ).pipe(Layer.provideMerge(layerDatabase));
  const layerStartRefusals = StartRefusals.layer.pipe(Layer.provide(layerDatabase));
  const layerControlAdmission = options.startAdmissionLayer ?? ControlAdmission.layer;
  const layerGoalContinuity = GoalContinuityRuntime.layer.pipe(Layer.provide(layerDatabase));
  const layerEnvironment = ServerEnvironment.layerIdentity.pipe(Layer.provide(layerServerConfig));
  const layerProvidedRegistry = registryLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerContinuationRequests,
        McpProviderSessions.layer,
        layerEnvironment,
        layerControlAdmission,
      ),
    ),
  );
  const layerAdmissionProbe =
    options.startRefusalProbeLayer === false
      ? Layer.empty
      : (options.startRefusalProbeLayer ??
        StartRefusalProbe.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerStores,
              layerControlAdmission,
              layerGoalContinuity,
              layerEnvironment,
            ),
          ),
        ));
  const layerEventSink = EventSink.layerFromStores.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerStores,
        layerStartRefusals,
        options.checkoutIntentLayer ?? Layer.empty,
        options.preparedStartCheckoutLayer ?? Layer.empty,
      ),
    ),
  );
  const wrapEventSink = options.wrapEventSink;
  const layerEventSinkProvided =
    wrapEventSink === undefined
      ? layerEventSink
      : Layer.effect(EventSink.EventSinkV2, Effect.map(EventSink.EventSinkV2, wrapEventSink)).pipe(
          Layer.provide(layerEventSink),
        );
  const layerRuntime = RuntimePolicy.layerEnforcingCeiling.pipe(
    Layer.provide(Layer.merge(layerRuntimeBase, layerServerSettings)),
  );
  const layerCommandReceiptStoreProvided = CommandReceiptStore.layer.pipe(
    Layer.provide(layerDatabase),
  );
  const layerIngestedInstances = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
    getInstance: () => Effect.undefined,
    getCatalogSource: () => undefined,
    ...options.providerInstances,
  });
  // One launch pacer for run execution, turn starts and recovery, as in the runtime layer.
  const layerDelegateLaunches = DelegateLaunches.layer.pipe(Layer.provide(layerIngestedInstances));
  const layerProviderEventIngestorProvided = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerIngestedInstances,
        layerStores,
        layerEventSinkProvided,
        layerIdAllocatorWithRandom,
        ThreadCommandExecutor.layer,
        GitVcsDriver.layer.pipe(
          Layer.provide(layerServerConfig),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );
  const layerVcsDriverRegistry = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provide(layerServerConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerCheckpointStore = CheckpointStore.layer.pipe(
    Layer.provide(layerVcsDriverRegistry),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerCheckpointServiceProvided = CheckpointService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCheckpointStore,
        layerIdAllocatorWithRandom,
        WorkspaceFolders.layer.pipe(
          Layer.provide(layerStores),
          Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
          Layer.provide(TaskFolderStore.layer.pipe(Layer.provide(layerDatabase))),
        ),
      ),
    ),
  );
  const layerContextHandoffServiceProvided = ContextHandoffService.layer.pipe(
    Layer.provide(layerIdAllocatorWithRandom),
  );
  const layerPersistence = Layer.mergeAll(
    layerStores,
    layerEventSinkProvided,
    layerCommandReceiptStoreProvided,
    layerIdAllocatorWithRandom,
    layerProviderEventIngestorProvided,
  );
  const layerCommandOutputHubProvided = CommandOutputRecorder.layer.pipe(
    Layer.provide(Layer.merge(layerEventSinkProvided, layerStores)),
  );
  const layerProviderSessionManagerBase = ProviderSessionManager.layerWithOptions({
    configureMcp: options.configureMcp ?? false,
    ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        AgentPullRequestEnds.layer,
        layerCommandOutputHubProvided,
        layerProvidedRegistry,
        layerEventSinkProvided,
        layerIdAllocatorWithRandom,
        McpProviderSessions.layer,
        options.mcpSessionRegistryLayer ?? McpSessionRegistryTestkit.layer,
        layerServerSettings,
        layerProviderEventIngestorProvided,
        layerStores,
        ProviderInstallationGate.layer,
        ThreadCommandExecutor.layer,
      ),
    ),
  );
  const { onSessionDetached, isMcpCallerAttached } = options;
  const layerProviderSessionManagerProvided =
    onSessionDetached === undefined && isMcpCallerAttached === undefined
      ? layerProviderSessionManagerBase
      : Layer.effect(
          ProviderSessionManager.ProviderSessionManagerV2,
          Effect.gen(function* () {
            const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
            return ProviderSessionManager.ProviderSessionManagerV2.of({
              ...sessions,
              ...(onSessionDetached === undefined
                ? {}
                : {
                    detach: (input) =>
                      sessions.detach(input).pipe(Effect.tap(() => onSessionDetached(input))),
                  }),
              ...(isMcpCallerAttached === undefined ? {} : { isMcpCallerAttached }),
            });
          }),
        ).pipe(Layer.provide(layerProviderSessionManagerBase));
  const layerProviderSwitchServiceProvided = ProviderSwitchService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerProvidedRegistry,
        layerStores,
        layerEventSinkProvided,
        layerStartRefusals,
      ),
    ),
  );
  const layerRunExecutionServiceProvided = RunExecutionService.layer.pipe(
    Layer.provide(layerAdmissionProbe),
    Layer.provide(
      Layer.mergeAll(
        layerDelegateLaunches,
        McpAppModelContext.layerEmpty,
        PreviewAgentActivity.layer,
        layerCheckpointServiceProvided,
        layerEventSinkProvided,
        layerIdAllocatorWithRandom,
        layerProviderEventIngestorProvided,
        layerServerSettings,
        layerStores,
        ThreadCommandExecutor.layer,
      ),
    ),
  );
  const layerRestartPreparation =
    options.restartPreparationLayer ??
    RestartPreparation.layer.pipe(Layer.provide(Layer.merge(layerStores, layerEventSinkProvided)));
  const layerNativeStartAdmission = NativeStartAdmission.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerStores,
        layerEventSinkProvided,
        layerControlAdmission,
        layerStartRefusals,
        options.preparedStartCheckoutLayer ?? Layer.empty,
      ),
    ),
  );
  const layerProviderTurnStartServiceProvided = RuntimeLayer.layerCapturedProviderTurnStart.pipe(
    Layer.provide(ProviderTurnStartService.layer),
    Layer.provide(
      Layer.mergeAll(
        layerNativeStartAdmission,
        layerGoalContinuity,
        layerEnvironment,
        layerControlAdmission,
        layerStartRefusals,
        layerRestartPreparation,
        layerProviderSwitchServiceProvided,
      ),
    ),
    Layer.provide(
      Layer.mergeAll(
        layerContextHandoffServiceProvided,
        layerDelegateLaunches,
        layerEventSinkProvided,
        layerIdAllocatorWithRandom,
        layerStores,
        layerProviderSessionManagerProvided,
        Layer.mock(ProviderAuthService.ProviderAuthService)({
          tryHandlePromptCommand: () => Effect.succeed(false),
        }),
        layerRunExecutionServiceProvided,
        layerRuntime,
        layerServerSettings,
        Layer.mock(ThreadWorktreeRestore)({
          markSetupPending: () => Effect.void,
          pendingSetup: () => Effect.undefined,
          setupDone: () => Effect.void,
          runSetupOnce: (_worktreePath, setup) => setup,
        }),
      ).pipe(Layer.provideMerge(layerServerConfig)),
    ),
  );
  const layerProviderTurnControlServiceProvided = ProviderTurnControlService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerEventSinkProvided,
        McpAppModelContext.layerEmpty,
        layerStores,
        layerProviderSessionManagerProvided,
      ),
    ),
  );
  const layerRuntimeRequestServiceProvided = RuntimeRequestService.layer.pipe(
    Layer.provide(Layer.merge(layerStores, layerProviderSessionManagerProvided)),
  );
  const layerCheckpointRollbackServiceProvided = CheckpointRollbackService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCheckpointServiceProvided,
        layerEventSinkProvided,
        layerIdAllocatorWithRandom,
        layerStores,
        layerProviderSessionManagerProvided,
        ThreadCommandExecutor.layer,
        layerRuntime,
        layerServerConfig,
        layerServerSettings,
      ),
    ),
  );
  const layerCheckpointCaptureServiceProvided = CheckpointCaptureService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCheckpointServiceProvided,
        layerEventSinkProvided,
        layerIdAllocatorWithRandom,
        layerStores,
        ThreadCommandExecutor.layer,
      ),
    ),
  );
  const layerRunFinalizationServiceProvided = RunFinalizationService.layer.pipe(
    Layer.provide(Layer.merge(layerCheckpointCaptureServiceProvided, layerStores)),
  );
  const layerThreadTitleRegenerationTest = Layer.succeed(
    ThreadTitleRegenerationService.ThreadTitleRegenerationService,
    ThreadTitleRegenerationService.ThreadTitleRegenerationService.of({
      execute: Effect.fn("ThreadTitleRegenerationService.execute")(function () {
        return Effect.void;
      }),
    }),
  );
  const layerOrchestratorProvided = Orchestrator.layer.pipe(
    Layer.provide(layerRestartPreparation),
    Layer.provide(
      Layer.mergeAll(
        layerCheckpointServiceProvided,
        CommandPolicy.layer,
        layerContextHandoffServiceProvided,
        layerPersistence,
        layerStartRefusals,
        layerAdmissionProbe,
        options.checkoutIntentLayer ?? Layer.empty,
        layerProvidedRegistry,
        layerContinuationRequests,
        layerRuntime,
        options.mcpSessionRegistryLayer ?? Layer.empty,
        layerProviderSessionManagerProvided,
        layerProviderSwitchServiceProvided,
        layerRunExecutionServiceProvided,
        layerServerSettings,
        TaskFolderStore.layer.pipe(Layer.provide(layerDatabase)),
        ThreadForkService.layer,
      ),
    ),
  );
  const layerThreadManagementStub = Layer.unwrap(
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      return Layer.mock(ThreadManagementService.ThreadManagementService)({
        // Replay fixtures run with every provider instance enabled.
        assertProviderInstanceEnabled: () => Effect.void,
        isProviderInstanceEnabledForProject: () => Effect.succeed(true),
        getCommandReceipt: receipts.getByCommandId,
        dispatch: orchestrator.dispatch,
        getThreadShell: orchestrator.getThreadShell,
        listActiveShellIndex: orchestrator.listActiveShellIndex,
        getProjectThreadRecords: ({ threadId }, fields, filter) =>
          orchestrator.getThreadRecords(threadId, fields, filter).pipe(Effect.orDie),
        stopDelegatedTasks: ({ threadId }) =>
          orchestrator
            .getThreadRecords(threadId, ["subagents"])
            .pipe(
              Effect.flatMap(({ subagents }) =>
                subagents.length === 0
                  ? Effect.void
                  : Effect.die("Replay stop fixture requires explicit delegated-child handling"),
              ),
            ),
        getThreadRecords: orchestrator.getThreadRecords,
        getThreadProjection: orchestrator.getThreadProjection,
        reconcileUnconfirmedSteer: orchestrator.reconcileUnconfirmedSteer,
        recoverDelegatedTask: orchestrator.recoverDelegatedTask,
        cancelDelegatedTask: orchestrator.cancelDelegatedTask,
        delegatedTaskResultPending: orchestrator.delegatedTaskResultPending,
        streamStoredEventsFrom: orchestrator.streamStoredEventsFrom,
        getThreadEventSequence: orchestrator.getThreadEventSequence,
        getMessageCount: orchestrator.getMessageCount,
      });
    }),
  ).pipe(Layer.provide(Layer.merge(layerOrchestratorProvided, layerCommandReceiptStoreProvided)));
  const layerThreadManagementProvided =
    options.useProductionThreadManagement === true
      ? ThreadManagementService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerOrchestratorProvided,
              layerProviderSessionManagerProvided,
              layerCommandReceiptStoreProvided,
              layerServerSettings,
              layerDatabase,
            ),
          ),
        )
      : layerThreadManagementStub;
  const layerContinuationWorkerProvided =
    options.runContinuationWorker === true
      ? ProviderContinuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerContinuationRequests,
              layerEffectOutboxProvided,
              layerStartRefusals,
              layerThreadManagementProvided,
              layerIdAllocatorWithRandom,
            ),
          ),
        )
      : Layer.empty;
  const layerCurrentRuntimeStop = RuntimeStop.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerStores,
        layerEventSinkProvided,
        layerProviderSessionManagerProvided,
        layerRestartPreparation,
      ),
    ),
  );
  // One instance for the executor and for tests that read maintenance from the runtime.
  const layerProjectionMaintenanceProvided = ProjectionMaintenance.layer.pipe(
    Layer.provide(layerStores),
  );
  const layerEffectExecutorBase = EffectWorker.layerExecutor.pipe(
    Layer.provide(layerCurrentRuntimeStop),
    Layer.provide(layerRestartPreparation),
    Layer.provide(
      Layer.mergeAll(
        layerRunFinalizationServiceProvided,
        layerCheckpointRollbackServiceProvided,
        layerProviderSessionManagerProvided,
        layerProviderTurnControlServiceProvided,
        layerProviderTurnStartServiceProvided,
        layerRuntimeRequestServiceProvided,
        layerThreadTitleRegenerationTest,
        layerServerSettings,
        layerThreadManagementProvided,
        layerStores,
        layerProjectionMaintenanceProvided,
      ),
    ),
  );
  const beforeEffectExecution = options.beforeEffectExecution;
  const layerEffectExecutorProvided = Layer.effect(
    EffectWorker.OrchestrationEffectExecutorV2,
    Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      const runtimeStop = yield* RuntimeStop.CurrentRuntimeStop;
      return EffectWorker.OrchestrationEffectExecutorV2.of({
        ...executor,
        execute: (effect, executionOptions) =>
          (beforeEffectExecution?.(effect) ?? Effect.void).pipe(
            Effect.andThen(executor.execute(effect, executionOptions)),
            Effect.provideService(RuntimeStop.CurrentRuntimeStop, runtimeStop),
          ),
      });
    }),
  ).pipe(Layer.provide(Layer.merge(layerEffectExecutorBase, layerCurrentRuntimeStop)));
  const layerEffectWorkerProvided = EffectWorker.layer.pipe(
    Layer.provide(
      RecoveryStartDenial.layer.pipe(
        Layer.provide(
          Layer.mergeAll(layerStores, layerEventSinkProvided, layerIdAllocatorWithRandom),
        ),
      ),
    ),
    Layer.provide(Layer.merge(layerStores, layerEffectExecutorProvided)),
  );
  const layerRuntimeRecoveryProvided = ProviderRuntimeRecoveryService.layer.pipe(
    // Startup recovery advances committed handoff messages through the live queue.
    Layer.provide(
      options.recoverOnStartup
        ? layerOrchestratorProvided.pipe(
            Layer.provide(ProviderTurnStartServiceTestkit.layerWorkspace),
            Layer.provide(layerServerConfig),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          )
        : Layer.empty,
    ),
    Layer.provide(
      // Environment identity needs the platform while it is built, not as a sibling.
      Layer.mergeAll(
        layerStores,
        layerEventSinkProvided,
        layerIdAllocatorWithRandom,
        layerServerSettings,
        layerStartRefusals,
        layerRestartPreparation,
        layerControlAdmission,
        layerGoalContinuity,
        layerEnvironment,
        layerDelegateLaunches,
      ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
  );
  const layerReplayRuntime = Layer.mergeAll(
    AgentPullRequestEnds.layer,
    layerCurrentRuntimeStop,
    PreviewAgentActivity.layer,
    layerRuntimeRecoveryProvided,
    layerStores,
    layerServerSettings,
    layerThreadManagementProvided,
    layerProviderSwitchServiceProvided,
    layerProviderTurnStartServiceProvided,
    layerEffectExecutorProvided,
    layerEffectOutboxProvided,
    layerOrchestratorProvided,
    layerProviderSessionManagerProvided,
    layerEffectWorkerProvided,
    layerEventSinkProvided,
    layerContinuationWorkerProvided,
    layerContinuationRequests,
    layerCommandOutputHubProvided,
    ThreadCommandExecutor.layer,
    // Upstream's runtime exposes these to the suites that build on the replay harness.
    layerProjectionMaintenanceProvided,
    layerRestartPreparation,
    layerRuntime,
    layerThreadTitleRegenerationTest,
    // The workspace's own instance, which the orchestrator and turn starts share.
    Layer.effect(
      BackgroundCompactionService.BackgroundCompactions,
      BackgroundCompactionService.BackgroundCompactions,
    ),
  ).pipe(
    Layer.provide(ProviderTurnStartServiceTestkit.layerWorkspace),
    Layer.provide(layerServerConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  if (options.runEffectWorker === false && options.recoverOnStartup !== true) {
    return layerReplayRuntime;
  }
  // Build recovery before runtime so it commits before the effect worker claims work.
  const layerStartupRecovery: Layer.Layer<never, Error | ReplayInfrastructureError> =
    options.recoverOnStartup === true
      ? Layer.effectDiscard(
          ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService.use(
            (recovery) => recovery.recover,
          ).pipe(Effect.orDie),
        ).pipe(Layer.provide(layerRuntimeRecoveryProvided))
      : Layer.empty;
  return Layer.effect(
    Orchestrator.OrchestratorV2,
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.recoverDelegatedTasks;
      if (options.runEffectWorker !== false) yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
      return orchestrator;
    }),
  ).pipe(Layer.provideMerge(layerReplayRuntime), Layer.provide(layerStartupRecovery));
}
