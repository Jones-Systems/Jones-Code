import * as WorktreeBranchSync from "./WorktreeBranchSync.ts";
import * as StartRefusal from "../jones/startRefusal/Store.ts";
import * as StartRefusalProbe from "../jones/startRefusal/Probe.ts";
import * as ControlAdmission from "../jones/orchestration/ControlAdmission.ts";
import * as GoalContinuityRuntime from "../jones/goals/continuity/RuntimeIntegration.ts";
import * as TaskContinuationStore from "../jones/taskContinuation/TaskContinuationStore.ts";
import * as RestartHoldRelease from "../jones/orchestration/RestartHoldRelease.ts";
import * as RestartPreparation from "../jones/orchestration/RestartPreparation.ts";
import * as PlannedUpdateContinuity from "../jones/updates/PlannedUpdateContinuity.ts";
import * as NativeCreationRepositorySqlite from "../jones/nativeCreation/NativeCreationRepositorySqlite.ts";
import * as NativeCreationAuthority from "../jones/nativeCreation/NativeCreationAuthority.ts";
import * as NativeCreationProviderExecutor from "../jones/nativeCreation/NativeCreationProviderExecutor.ts";
import * as NativeStartAdmission from "../jones/nativeCreation/NativeStartAdmission.ts";
import * as RecoveryStartDenial from "../jones/provider/RecoveryStartDenial.ts";
import * as StartAdmission from "../jones/provider/StartAdmission.ts";
import * as UnattendedStartAdmission from "../jones/provider/UnattendedStartAdmission.ts";
import * as GoalContinuity from "../jones/goals/continuity/GoalContinuity.ts";
import * as RuntimeStop from "../jones/runtime/RuntimeStop.ts";
import * as CapturedRuntimeStop from "../jones/provider/CapturedRuntimeStop.ts";
import * as ProviderConversationReselection from "../jones/runtime/ProviderConversationReselection.ts";
import * as OrphanedRunRecords from "../jones/orchestration/OrphanedRunRecords.ts";
import * as ThreadMetadataReads from "../jones/orchestration/threadMetadataReads.ts";
import * as ThreadSelfConfiguration from "../jones/threadConfiguration/ThreadSelfConfiguration.ts";
import * as TitleStore from "../jones/threadTitle/store.ts";
import * as WorkspaceLifecycleRuntime from "../jones/workspaceLifecycle/RuntimeIntegration.ts";
import * as WorkspaceProvenance from "../jones/workspaceLifecycle/Provenance.ts";
import * as PreparedStartCheckout from "../jones/workspaceLifecycle/PreparedStartCheckout.ts";
import * as ConversationPolicy from "../jones/conversationWorkspace/ConversationPolicy.ts";
import * as IngressProvenance from "../jones/ingressProvenance/IngressProvenanceService.ts";
import * as WorktreeMcpService from "../mcp/WorktreeMcpService.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as DependencyChanges from "../jones/threadResultDependencies/DependencyChanges.ts";
import * as GuestShareService from "../guest/GuestShareService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as McpAppRequests from "../mcpApps/McpAppRequests.ts";
import * as McpSignInNotices from "../mcp/McpSignInNotices.ts";
import * as McpSignIn from "../mcpApps/McpSignIn.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "../project/AgentSessionScanner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ThreadWorkspaceService from "../project/ThreadWorkspaceService.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import * as CheckpointCaptureService from "./CheckpointCaptureService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CommandPolicy from "./CommandPolicy.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderContinuationService from "./ProviderContinuationService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSwitchService from "./ProviderSwitchService.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import { layerThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as WorkflowRuntime from "../workflows/WorkflowRuntime.ts";
import * as ThreadIssueService from "./ThreadIssueService.ts";
import * as ThreadImportService from "./ThreadImportService.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadForkService from "./ThreadForkService.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as FeedbackStore from "../feedback/FeedbackStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";

export const layerEventInfrastructure = Layer.mergeAll(
  OrchestrationEventStore.layer,
  OrchestrationCommandReceipts.layer,
);

const nativeCreationOwnersProvided = Layer.merge(
  NativeCreationRepositorySqlite.layer,
  NativeCreationAuthority.NativeCreationAuthorityUnavailable.pipe(
    Layer.provide(Layer.merge(NativeCreationRepositorySqlite.layer, AuthSessions.layer)),
  ),
);

// The same layer objects serve core, native starts and the external dependency
// reactor. Probe success cannot substitute for the recorded start admission.
const layerGoalContinuity = GoalContinuityRuntime.layer;
export const layerStartAdmission = StartRefusalProbe.layer.pipe(
  Layer.provideMerge(StartRefusal.layer),
  Layer.provideMerge(ControlAdmission.layer),
  Layer.provide(layerGoalContinuity),
  Layer.provide(ProjectionStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
);

const layerWorkspaceFoldersProvided = WorkspaceFolders.layer.pipe(
  Layer.provide(Layer.mergeAll(ProjectStore.layer, TaskFolderStore.layer, GitVcsDriver.layer)),
);

const layerRuntimePolicyProvided = RuntimePolicy.layerFromProjectStore.pipe(
  Layer.provide(layerWorkspaceFoldersProvided),
  Layer.provide(AgentSourceControlEnvironment.layer),
  Layer.provide(ProjectStore.layer),
);

const layerEventStoreProvided = EventStore.layerFromOrchestrationEventStore.pipe(
  Layer.provide(layerEventInfrastructure),
);
const layerCommandReceiptStoreProvided = CommandReceiptStore.layerFromApplicationReceipts.pipe(
  Layer.provide(layerEventInfrastructure),
);

const layerStores = Layer.mergeAll(
  layerEventInfrastructure,
  layerEventStoreProvided,
  ProjectionStore.layer,
  ProjectStore.layer,
  layerCommandReceiptStoreProvided,
  EffectOutbox.layer,
  TurnItemPositionStore.layer,
);

const layerPreparedStartCheckout = PreparedStartCheckout.layer.pipe(
  Layer.provide(Layer.merge(GitVcsDriver.layer, ServerEnvironment.layerIdentity)),
);

export const layerEventSink = EventSink.layerFromStores.pipe(
  Layer.provide(StartRefusal.layer),
  Layer.provide(DependencyChanges.layer),
  Layer.provide(nativeCreationOwnersProvided),
  Layer.provide(layerStores),
  Layer.provide(layerPreparedStartCheckout),
);
const layerRestartPreparationProvided = RestartPreparation.layer.pipe(
  Layer.provide(Layer.merge(layerStores, layerEventSink)),
);
// Construct admission where the worker's stores are already memoized. No second
// sink, outbox, receipt store or captured provider runtime is created here.
export const layerNativeStartAdmission = NativeStartAdmission.layer.pipe(
  Layer.provide(
    Layer.mergeAll(layerStores, layerEventSink, ControlAdmission.layer, StartRefusal.layer),
  ),
  Layer.provide(layerPreparedStartCheckout),
);
const layerProjectionMaintenanceProvided = ProjectionMaintenance.layer.pipe(
  Layer.provide(layerStores),
);
const layerLegacyV1ThreadImporterProvided = LegacyV1ThreadImporter.layer.pipe(
  Layer.provide(layerEventSink),
);

export const layerProjectService = ProjectService.layer.pipe(
  Layer.provide(ThreadMetadataReads.layer),
  Layer.provide(
    Layer.mergeAll(
      ProjectStore.layer,
      ProjectionStore.layer,
      layerEventSink,
      IdAllocator.layer,
      layerLegacyV1ThreadImporterProvided,
    ),
  ),
);

const layerProviderEventIngestorProvided = ProviderEventIngestor.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerEventSink,
      IdAllocator.layer,
      ProjectionStore.layer,
      ThreadCommandExecutor.layer,
      GitVcsDriver.layer,
    ),
  ),
);

const layerCheckpointServiceProvided = CheckpointService.layer.pipe(
  Layer.provide(Layer.merge(IdAllocator.layer, layerWorkspaceFoldersProvided)),
);
const layerContextHandoffServiceProvided = ContextHandoffService.layer.pipe(
  Layer.provide(IdAllocator.layer),
);

const layerProviderSwitchServiceProvided = ProviderSwitchService.layer.pipe(
  Layer.provide(Layer.mergeAll(layerStores, layerEventSink, StartRefusal.layer)),
  Layer.provide(ProviderAdapterRegistry.layerFromProviderInstanceRegistry),
);

const layerCommandOutputHubProvided = CommandOutputHub.layer.pipe(
  Layer.provide(Layer.merge(layerEventSink, ProjectionStore.layer)),
);

const layerProviderSessionManagerProvided = ProviderSessionManager.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerCommandOutputHubProvided,
      ProviderAdapterRegistry.layerFromProviderInstanceRegistry,
      layerEventSink,
      layerEventStoreProvided,
      IdAllocator.layer,
      layerProviderEventIngestorProvided,
      ProjectionStore.layer,
      ProviderInstallationGate.layer,
      ThreadCommandExecutor.layer,
      ThreadViewers.layer,
    ),
  ),
);

const layerProviderAuthServiceProvided = ProviderAuthService.layer.pipe(
  Layer.provide(Layer.merge(ProjectionStore.layer, layerProviderSessionManagerProvided)),
);

const layerPlannedUpdateContinuityProvided = PlannedUpdateContinuity.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProjectionStore.layer,
      layerProviderSessionManagerProvided,
      ThreadCommandExecutor.layer,
    ),
  ),
);
const currentRuntimeStopProvided = RuntimeStop.layer.pipe(
  Layer.provide(layerRestartPreparationProvided),
  Layer.provide(
    Layer.mergeAll(
      layerEventSink,
      layerProviderSessionManagerProvided,
      ProjectionStore.layer,
      AuthSessions.layer,
    ),
  ),
);
const providerConversationReselectionProvided = ProviderConversationReselection.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerEventSink,
      layerCommandReceiptStoreProvided,
      layerProviderSessionManagerProvided,
      ProjectionStore.layer,
      AuthSessions.layer,
      ThreadCommandExecutor.layer,
    ),
  ),
);

const layerRunExecutionServiceProvided = RunExecutionService.layer.pipe(
  Layer.provide(layerStartAdmission),
  Layer.provide(ProjectionStore.layer),
  Layer.provide(
    Layer.mergeAll(
      DelegateLaunches.layer,
      McpAppModelContext.layer,
      PreviewAgentActivity.layer,
      layerCheckpointServiceProvided,
      layerEventSink,
      ThreadViewers.layer,
      IdAllocator.layer,
      layerProviderEventIngestorProvided,
      TurnItemPositionStore.layer,
      ThreadCommandExecutor.layer,
    ),
  ),
);

/** Static registrations are captured once; invocation-local claim/native-guard
 * contexts remain inherited from the actual worker and executor. The provider
 * implementation deliberately reads these ports during start, after build. */
export const layerCapturedProviderTurnStart = Layer.effect(
  ProviderTurnStartService.ProviderTurnStartServiceV2,
  Effect.gen(function* () {
    const starts = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
    const admission = yield* StartAdmission.StartAdmission;
    const goals = yield* GoalContinuity.GoalContinuity;
    const control = yield* ControlAdmission.ControlAdmission;
    const refusals = yield* StartRefusal.StartRefusals;
    const restart = yield* RestartPreparation.RestartPreparation;
    const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
    const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(StartAdmission.StartAdmission, admission),
        Effect.provideService(GoalContinuity.GoalContinuity, goals),
        Effect.provideService(ControlAdmission.ControlAdmission, control),
        Effect.provideService(StartRefusal.StartRefusals, refusals),
        Effect.provideService(RestartPreparation.RestartPreparation, restart),
        Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, environment),
      );
    return ProviderTurnStartService.ProviderTurnStartServiceV2.of({
      ...starts,
      start: Effect.fn("ProviderTurnStartService.ProviderTurnStartServiceV2.start")(
        (
          input: Parameters<
            ProviderTurnStartService.ProviderTurnStartServiceV2["Service"]["start"]
          >[0],
        ) => provide(starts.start(input)),
      ),
      ...(starts.startNative === undefined
        ? {}
        : {
            startNative: (input) => provide(starts.startNative!(input)),
          }),
    });
  }),
);

const layerProviderTurnStartServiceProvided = layerCapturedProviderTurnStart.pipe(
  Layer.provide(ProviderTurnStartService.layer),
  // Fresh Auto replacement uses the same contextual checks as launch.
  Layer.provide(ManagedProjectFolders.layer),
  Layer.provide(Layer.merge(ProjectStore.layer, GitVcsDriver.layer)),
  Layer.provide(layerNativeStartAdmission),
  Layer.provide(StartRefusal.layer),
  Layer.provide(layerGoalContinuity),
  Layer.provide(TaskContinuationStore.layer),
  Layer.provide(layerProviderSwitchServiceProvided),
  Layer.provide(ControlAdmission.layer),
  Layer.provide(layerRestartPreparationProvided),
  Layer.provide(layerPlannedUpdateContinuityProvided),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(IngressProvenance.layer),
  Layer.provide(
    Layer.mergeAll(
      DelegateLaunches.layer,
      BackgroundCompactionService.layer,
      layerContextHandoffServiceProvided,
      layerEventSink,
      IdAllocator.layer,
      ProjectionStore.layer,
      ProjectStore.layer,
      layerProviderSessionManagerProvided,
      layerProviderAuthServiceProvided,
      layerRunExecutionServiceProvided,
      layerRuntimePolicyProvided,
      TurnItemPositionStore.layer,
      layerThreadWorktreeRestore,
    ),
  ),
);

const nativeCreationProviderExecutorProvided = NativeCreationProviderExecutor.layer.pipe(
  Layer.provide(layerRestartPreparationProvided),
  Layer.provide(
    Layer.mergeAll(
      layerProviderTurnStartServiceProvided,
      ProviderAdapterRegistry.layerFromProviderInstanceRegistry,
      nativeCreationOwnersProvided,
      layerCommandReceiptStoreProvided,
    ),
  ),
);

const layerProviderTurnControlServiceProvided = ProviderTurnControlService.layer.pipe(
  Layer.provide(IngressProvenance.layer),
  Layer.provide(
    Layer.mergeAll(
      layerEventSink,
      McpAppModelContext.layer,
      ProjectionStore.layer,
      layerProviderSessionManagerProvided,
    ),
  ),
);
const layerRuntimeRequestServiceProvided = RuntimeRequestService.layer.pipe(
  Layer.provide(Layer.merge(ProjectionStore.layer, layerProviderSessionManagerProvided)),
);
const layerCheckpointRollbackServiceProvided = CheckpointRollbackService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProjectStore.layer,
      layerCheckpointServiceProvided,
      layerEventSink,
      IdAllocator.layer,
      ProjectionStore.layer,
      layerProviderSessionManagerProvided,
      ThreadCommandExecutor.layer,
      layerRuntimePolicyProvided,
    ),
  ),
);
const layerCheckpointCaptureServiceProvided = CheckpointCaptureService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerCheckpointServiceProvided,
      layerEventSink,
      IdAllocator.layer,
      ProjectionStore.layer,
      ThreadCommandExecutor.layer,
    ),
  ),
);
const layerRunFinalizationServiceProvided = RunFinalizationService.layer.pipe(
  Layer.provide(Layer.merge(layerCheckpointCaptureServiceProvided, ProjectionStore.layer)),
);

const layerOrchestratorProvided = Orchestrator.layer.pipe(
  Layer.provide(GitVcsDriver.layer),
  Layer.provide(layerStartAdmission),
  Layer.provide(layerPlannedUpdateContinuityProvided),
  Layer.provide(nativeCreationOwnersProvided),
  Layer.provide(DependencyChanges.layer),
  Layer.provide(
    Layer.mergeAll(
      BackgroundCompactionService.layer,
      layerCheckpointServiceProvided,
      CommandPolicy.layer,
      layerStores,
      layerEventSink,
      layerCommandReceiptStoreProvided,
      layerContextHandoffServiceProvided,
      IdAllocator.layer,
      ProjectStore.layer,
      TaskFolderStore.layer,
      ProviderAdapterRegistry.layerFromProviderInstanceRegistry,
      // Reuse the continuation worker's layer reference so memoization shares one request queue.
      ProviderContinuationRequests.layer,
      layerProviderEventIngestorProvided,
      layerRuntimePolicyProvided,
      layerProviderSessionManagerProvided,
      layerProviderSwitchServiceProvided,
      layerRunExecutionServiceProvided,
      ThreadForkService.layer,
      currentRuntimeStopProvided,
    ),
  ),
);

// One scanner serves the wizard's scan and imports, so imports can reuse its candidates.
const layerAgentSessionScannerProvided = AgentSessionScanner.layer.pipe(
  Layer.provide(ProviderSessionRuntime.layer),
);
const layerAgentSessionImporterProvided = AgentSessionImporter.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerAgentSessionScannerProvided,
      layerProjectService,
      layerOrchestratorProvided,
      layerEventSink,
      IdAllocator.layer,
      ProviderSessionRuntime.layer,
      ProviderAdapterRegistry.layerFromProviderInstanceRegistry,
      ThreadCommandExecutor.layer,
      layerProjectionMaintenanceProvided,
    ),
  ),
);

const layerThreadManagementProvided = ThreadManagementService.layerWithLegacyImporter.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerOrchestratorProvided,
      layerLegacyV1ThreadImporterProvided,
      layerCommandReceiptStoreProvided,
      layerProviderSessionManagerProvided,
      layerThreadWorktreeRestore,
      // Memoized: the same hub the session manager and the runtime export.
      layerCommandOutputHubProvided,
    ),
  ),
);
export const layerProjectSetupScriptRunner = ProjectSetupScriptRunner.layer.pipe(
  Layer.provide(layerProjectService),
  // Whether a thread came from a linked environment, which skips setup.
  Layer.provide(ProjectionStore.layer),
);
const layerManagedProjectFoldersProvided = ManagedProjectFolders.layer.pipe(
  Layer.provide(layerProjectService),
);
const layerThreadLaunchProvided = ThreadLaunchService.layerProduction.pipe(
  Layer.provide(ThreadMetadataReads.layer),
  Layer.provide(
    Layer.mergeAll(
      nativeCreationProviderExecutorProvided,
      nativeCreationOwnersProvided,
      EffectOutbox.layer,
      layerEventStoreProvided,
      layerManagedProjectFoldersProvided,
      layerThreadManagementProvided,
      layerCommandReceiptStoreProvided,
      layerEventSink,
      ProjectionStore.layer,
      IdAllocator.layer,
    ).pipe(
      Layer.provideMerge(layerProjectSetupScriptRunner),
      Layer.provideMerge(layerProjectService),
    ),
  ),
);
const layerThreadImportProvided = ThreadImportService.layer.pipe(
  Layer.provide(Layer.merge(layerEventSink, layerThreadManagementProvided)),
);
const layerWorkflowsProvided = WorkflowRuntime.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadLaunchProvided,
      layerThreadManagementProvided,
      ThreadIssueService.layer.pipe(Layer.provide(layerOrchestratorProvided)),
    ).pipe(Layer.provideMerge(layerProjectService)),
  ),
  // Layers memoize by reference, so these are the links Settings and agents use.
  Layer.provide(PeerMcpClient.layer.pipe(Layer.provideMerge(PeerLinks.layer))),
);
const layerSecretRequestsProvided = SecretRequests.layer.pipe(
  Layer.provide(layerThreadManagementProvided),
);
// Cards are shown from /mcp and answered over WebSocket; one instance serializes both.
const layerFeedbackStoreProvided = FeedbackStore.layer.pipe(
  Layer.provide(layerThreadManagementProvided),
);
const layerScheduledTaskProvided = ScheduledTaskService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadLaunchProvided,
      layerThreadManagementProvided,
      layerManagedProjectFoldersProvided,
      layerSecretRequestsProvided,
      ProcessRunner.layer,
    ),
  ),
);
const layerThreadWorkspaceServiceProvided = ThreadWorkspaceService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerManagedProjectFoldersProvided,
      layerThreadManagementProvided,
      layerScheduledTaskProvided,
    ).pipe(Layer.provideMerge(layerProjectService)),
  ),
);
const layerProviderContinuationWorkerProvided = ProviderContinuationService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProviderContinuationRequests.layer,
      StartRefusal.layer,
      layerThreadManagementProvided,
      IdAllocator.layer,
      EffectOutbox.layer,
    ),
  ),
);
const layerThreadTitleRegenerationProvided = ThreadTitleRegenerationService.layer.pipe(
  Layer.provide(TitleStore.layer),
  Layer.provide(
    Layer.mergeAll(
      layerThreadManagementProvided,
      ProjectStore.layer,
      TextGeneration.layer.pipe(Layer.provide(ProviderInstallationGate.layer)),
    ),
  ),
);
const layerEffectExecutorProvided = CapturedRuntimeStop.layer.pipe(
  Layer.provide(EffectWorker.layerExecutor),
  Layer.provide(layerRestartPreparationProvided),
  Layer.provide(
    Layer.mergeAll(
      layerRunFinalizationServiceProvided,
      layerCommandReceiptStoreProvided,
      layerCheckpointRollbackServiceProvided,
      layerProviderSessionManagerProvided,
      layerProviderTurnControlServiceProvided,
      layerProviderTurnStartServiceProvided,
      layerRuntimeRequestServiceProvided,
      layerThreadTitleRegenerationProvided,
      layerThreadManagementProvided,
      currentRuntimeStopProvided,
      ProjectionStore.layer,
      layerProjectionMaintenanceProvided,
    ),
  ),
);
const layerEffectWorkerProvided = EffectWorker.layer.pipe(
  Layer.provide(
    RecoveryStartDenial.layer.pipe(
      Layer.provide(Layer.mergeAll(layerStores, layerEventSink, IdAllocator.layer)),
    ),
  ),
  Layer.provide(
    Layer.mergeAll(
      layerStores,
      layerEffectExecutorProvided,
      nativeCreationProviderExecutorProvided,
      nativeCreationOwnersProvided,
    ),
  ),
);
const layerProviderRuntimeRecoveryProvided = ProviderRuntimeRecoveryService.layer.pipe(
  Layer.provide(layerPreparedStartCheckout),
  Layer.provide(
    Layer.mergeAll(
      DelegateLaunches.layer,
      layerEffectWorkerProvided,
      layerOrchestratorProvided,
      layerStores,
      layerEventSink,
      UnattendedStartAdmission.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ControlAdmission.layer,
            layerRestartPreparationProvided,
            layerGoalContinuity,
            ServerEnvironment.layerIdentity,
            StartRefusal.layer,
          ),
        ),
      ),
      IdAllocator.layer,
      ProjectionStore.layer,
      OrphanedRunRecords.layer.pipe(Layer.provide(Layer.merge(layerEventSink, IdAllocator.layer))),
    ),
  ),
);

const layerMcpAppRequestsProvided = McpAppRequests.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      McpAppModelContext.layer,
      layerOrchestratorProvided,
      layerThreadManagementProvided,
      layerProviderSessionManagerProvided,
    ),
  ),
);

const layerMcpSignInProvided = McpSignIn.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadManagementProvided,
      layerProviderSessionManagerProvided,
      ProjectionStore.layer,
      McpSignInNotices.layer.pipe(
        Layer.provide(Layer.mergeAll(ProjectionStore.layer, layerEventSink, IdAllocator.layer)),
      ),
    ),
  ),
);

export const layer = Layer.mergeAll(
  DelegateLaunches.layer,
  BackgroundCompactionService.layer,
  layerGoalContinuity,
  layerStores,
  layerEventSink,
  layerStartAdmission,
  layerPlannedUpdateContinuityProvided,
  currentRuntimeStopProvided,
  RestartHoldRelease.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ControlAdmission.layer,
        layerRestartPreparationProvided,
        layerProviderSessionManagerProvided,
        layerThreadManagementProvided,
      ),
    ),
  ),
  providerConversationReselectionProvided,
  ThreadSelfConfiguration.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerEventSink,
        ProjectionStore.layer,
        layerProviderSessionManagerProvided,
        ThreadCommandExecutor.layer,
        layerProviderSwitchServiceProvided,
        layerOrchestratorProvided,
      ),
    ),
  ),
  layerCommandOutputHubProvided,
  layerOrchestratorProvided,
  layerMcpAppRequestsProvided,
  layerMcpSignInProvided,
  layerThreadManagementProvided,
  layerEffectWorkerProvided,
  layerProviderSessionManagerProvided,
  layerProviderAuthServiceProvided,
  layerProviderRuntimeRecoveryProvided,
  layerProjectionMaintenanceProvided,
  layerLegacyV1ThreadImporterProvided,
);

import * as LegacyCleanup from "../jones/legacyBootstrap/TerminalCleanupWorker.ts";

export const layerProduction = Layer.mergeAll(
  layerCommandReceiptStoreProvided,
  WorktreeBranchSync.layer.pipe(
    Layer.provide(Layer.merge(layerThreadManagementProvided, ProjectionStore.layer)),
  ),
  layerManagedProjectFoldersProvided,
  layerThreadLaunchProvided,
  layerThreadImportProvided,
  layerScheduledTaskProvided,
  layerWorkflowsProvided,
  layerThreadWorkspaceServiceProvided,
  layerSecretRequestsProvided,
  layerFeedbackStoreProvided,
  GuestShareService.layer.pipe(
    Layer.provide(Layer.merge(layerOrchestratorProvided, layerCommandOutputHubProvided)),
  ),
  UsageLimitRecoveryWorker.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProjectionStore.layer,
        layerThreadManagementProvided,
        layerOrchestratorProvided,
      ),
    ),
  ),
  layerProviderContinuationWorkerProvided,
  layerAgentSessionScannerProvided,
  layerAgentSessionImporterProvided,
  // Terminal launch restores through it, so turn start still runs setup.
  layerThreadWorktreeRestore,
  EffectOutbox.layerPruneWorker.pipe(Layer.provide(EffectOutbox.layer)),
).pipe(
  Layer.provideMerge(layer),
  Layer.provide(ResourceCleanupService.layer.pipe(Layer.provide(layerScheduledTaskProvided))),
  Layer.provideMerge(layerProjectService),
  Layer.provide(Scheduler.layer),
  Layer.provideMerge(layerEventInfrastructure),
  Layer.provideMerge(WorkspaceLifecycleRuntime.layer),
  Layer.provideMerge(WorkspaceProvenance.layerLive),
  Layer.provideMerge(
    WorktreeMcpService.layer.pipe(
      Layer.provide(Layer.merge(layerThreadManagementProvided, layerProjectSetupScriptRunner)),
      // Thread management restores missing worktrees through projects, and this
      // provision sits below the shared project layer above, so supply the same
      // memoized reference to both rather than as a parallel sibling.
      Layer.provide(layerProjectService),
    ),
  ),
  Layer.provideMerge(ConversationPolicy.layer),
  // Provide the same queue to every nested production consumer, including
  // ResourceCleanup dependencies that build the launch/sink graph first.
  Layer.provideMerge(LegacyCleanup.layer),
);
