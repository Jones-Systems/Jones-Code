import * as Effect from "effect/Effect";
import { runJonesMigrations } from "./JonesMigrationGuard.ts";

import JonesMigration0001 from "./Migrations/001_JonesWorktreeOwnershipLeases.ts";
import JonesMigration0002 from "./Migrations/002_JonesProjectionThreadRuntimeIdentity.ts";
import JonesMigration0003 from "./Migrations/003_JonesNativeCreationIntents.ts";
import JonesMigration0004 from "./Migrations/004_JonesNativeCreationCommandIdentities.ts";
import JonesMigration0005 from "./Migrations/005_JonesWorkstreamsNativeAttempts.ts";
import JonesMigration0006 from "./Migrations/006_JonesWorkstreamsProviderEnrollments.ts";

import JonesMigration0100 from "./Migrations/100_JonesNativeCreationExecution.ts";
import JonesMigration0101 from "./Migrations/101_JonesNativeWorkspacePreparation.ts";
import JonesMigration0104 from "./Migrations/104_JonesDeletionAdmission.ts";

import JonesMigration0103 from "./Migrations/103_JonesRuntimeStop.ts";

// Preserve the released Jones identities. New Jones migrations start at 100;
// IDs 7–99 belong to known foreign histories, never to this rebuild's loader.
import JonesMigration0102 from "./Migrations/102_JonesImportedHistoryChoices.ts";
import JonesMigration0105 from "./Migrations/105_JonesUpstreamReferenceIsolation.ts";

import JonesMigration0106 from "./Migrations/106_JonesPlannedUpdateContinuity.ts";

import JonesMigration0107 from "./Migrations/107_JonesWorkstreamsSettlementProofs.ts";

import JonesMigration0108 from "./Migrations/108_JonesPhysicalProcessEvidence.ts";

import JonesMigration0109 from "./Migrations/109_JonesOrdinaryCheckoutLifecycle.ts";

import JonesMigration0110 from "./Migrations/110_JonesThreadLookupIndexes.ts";
import JonesMigration0111 from "./Migrations/111_JonesClientSettlementCommands.ts";

import JonesMigration0112 from "./Migrations/112_JonesClientLaunchRequests.ts";

import JonesMigration0114 from "./Migrations/114_JonesSelfSettlementProjectItems.ts";
import JonesMigration0115 from "./Migrations/115_JonesScheduledWebhookPendingRuns.ts";

import JonesMigration0116 from "./Migrations/116_JonesRemoteAdmission.ts";

import JonesMigration0117 from "./Migrations/117_JonesRemoteDelegationIntents.ts";

import JonesMigration0118 from "./Migrations/118_JonesRemoteAdmissionIntegration.ts";

import JonesMigration0119 from "./Migrations/119_JonesPeerEnvironmentLinks.ts";

import JonesMigration0120 from "./Migrations/120_JonesSettlementRestores.ts";
import JonesMigration0121 from "./Migrations/121_JonesRemoteTaskObservations.ts";

import JonesMigration0122 from "./Migrations/122_JonesThreadLinks.ts";

import JonesMigration0123 from "./Migrations/123_JonesWorkspaceLifecycle.ts";
import JonesMigration0124 from "./Migrations/124_JonesTaskContinuations.ts";
import JonesMigration0129 from "./Migrations/129_JonesCodexFailover.ts";

import JonesMigration0130 from "./Migrations/130_JonesThreadTitleRefinement.ts";

import JonesMigration0132 from "./Migrations/132_JonesOwnerSelections.ts";
import JonesMigration0133 from "./Migrations/133_JonesThreadResultDependencies.ts";
import JonesMigration0134 from "./Migrations/134_JonesGoalContinuity.ts";
import JonesMigration0135 from "./Migrations/135_JonesIdleWorktreeAdmission.ts";
import JonesMigration0136 from "./Migrations/136_JonesWorkspaceProvenance.ts";
import JonesMigration0137 from "./Migrations/137_JonesNativeCreationLeaseRenewal.ts";

import JonesMigration0138 from "./Migrations/138_JonesWorkspaceRetirement.ts";
import JonesMigration0139 from "./Migrations/139_JonesConversationWorkspace.ts";

// These unpublished allocations follow canonical main. Keep the original
// effect-module paths and bytes so the native transition fixtures stay pinned.
import JonesMigration0140 from "./Migrations/125_JonesWorkstreamsNative.ts";
import JonesMigration0141 from "./Migrations/126_JonesWorkstreamsSourceEnrollments.ts";
import JonesMigration0142 from "./Migrations/127_JonesWorkstreamsRollupAttempts.ts";
import JonesMigration0143 from "./Migrations/128_JonesWorkstreamsPeerSessionPins.ts";
import JonesMigration0144 from "./Migrations/129_JonesWorkstreamsMemberBindings.ts";
import JonesMigration0145 from "./Migrations/130_JonesWorkstreamsForwardReceipts.ts";

import JonesMigration0146 from "./Migrations/146_JonesSettlementOriginRetention.ts";
import JonesMigration0147 from "./Migrations/147_JonesQueueHolds.ts";
import JonesMigration0148 from "./Migrations/148_JonesNativeExecutionProcessCustody.ts";
import JonesMigration0149 from "./Migrations/149_JonesOrdinaryCheckoutProcessCustody.ts";
import JonesMigration0150 from "./Migrations/150_JonesAuthSessionClientMetadata.ts";
import JonesMigration0151 from "./Migrations/151_JonesWorkspaceRuntimeUses.ts";
import JonesMigration0152 from "./Migrations/152_JonesPeerLinksAdoption.ts";
import JonesMigration0153 from "./Migrations/153_JonesPersonalWorkstreams.ts";
import JonesMigration0154 from "./Migrations/154_JonesStartRefusals.ts";
import JonesMigration0155 from "./Migrations/155_JonesPeerWakeObligations.ts";
import JonesMigration0156 from "./Migrations/156_JonesWorkspaceDutyLifetimes.ts";
import JonesMigration0157 from "./Migrations/157_JonesRemoteAdmissionReview.ts";
import JonesMigration0158 from "./Migrations/158_JonesWorkstreamAutoRoute.ts";
import JonesMigration0159 from "./Migrations/159_JonesWorkstreamLifecycleRevision.ts";
import JonesMigration0160 from "./Migrations/160_JonesWorkstreamSnooze.ts";
import JonesMigration0161 from "./Migrations/161_JonesWorkstreamNameIcons.ts";
import JonesMigration0162 from "./Migrations/162_JonesOrdinaryPreparation.ts";
import JonesMigration0163 from "./Migrations/163_JonesRemoteSendReceipts.ts";
import JonesMigration0164 from "./Migrations/164_JonesLegacyBootstrap.ts";
import JonesMigration0165 from "./Migrations/165_JonesRequestManagement.ts";
import JonesMigration0166 from "./Migrations/166_JonesTaskFolderTeardown.ts";
import JonesMigration0167 from "./Migrations/167_JonesWorkflowAgentJournal.ts";
import JonesMigration0168 from "./Migrations/168_JonesPersonalWorkstreamFleet.ts";
import JonesMigration0169 from "./Migrations/169_JonesPreparedStartCheckouts.ts";
import JonesMigration0170 from "./Migrations/170_JonesDiscardedSteerBatches.ts";
import JonesMigration0171 from "./Migrations/171_JonesWakeSteerOutcomes.ts";
import JonesMigration0172 from "./Migrations/172_JonesDelegatedLaunchFences.ts";
import JonesMigration0173 from "./Migrations/173_JonesTaskOwnedStops.ts";

import JonesMigration0174 from "./Migrations/174_JonesTaskStopAttempts.ts";
import JonesMigration0175 from "./Migrations/175_JonesProjectRootRecovery.ts";
import JonesMigration0176 from "./Migrations/176_JonesAutoAccountBindings.ts";
import JonesMigration0177 from "./Migrations/177_JonesDirectRemoteChildSends.ts";
import JonesMigration0178 from "./Migrations/178_JonesRemoteAdmissionQuestionAnswers.ts";
import JonesMigration0179 from "./Migrations/179_JonesThreadLinkMirrorRevision.ts";
import JonesMigration0180 from "./Migrations/180_JonesPeerLinkSourceReadGrants.ts";
import JonesMigration0181 from "./Migrations/181_JonesSlotPools.ts";
import JonesMigration0182 from "./Migrations/182_JonesWorkstreamRoutedUnseen.ts";
import JonesMigration0183 from "./Migrations/183_JonesUserResponseRequestCancellations.ts";
import JonesMigration0184 from "./Migrations/184_JonesWorktreePublish.ts";
import JonesMigration0185 from "./Migrations/185_JonesDispatcherSlots.ts";
import JonesMigration0186 from "./Migrations/186_JonesIngressProvenanceGuardHolds.ts";
import JonesMigration0187 from "./Migrations/187_JonesAccountRoutingPolicies.ts";
import JonesMigration0188 from "./Migrations/188_JonesAccountRoutingProvenance.ts";
import JonesMigration0189 from "./Migrations/189_JonesDispatcherFailover.ts";
import JonesMigration0190 from "./Migrations/190_JonesUsageLimitRecovery.ts";
import JonesMigration0191 from "./Migrations/191_JonesHistoryMirrorControlPlane.ts";
import JonesMigration0192 from "./Migrations/192_JonesUnreleasedWorkspaceClaims.ts";
import JonesMigration0193 from "./Migrations/193_JonesLinkedSendOrigins.ts";
import JonesMigration0194 from "./Migrations/194_JonesLinkedSendRejections.ts";
import JonesMigration0195 from "./Migrations/195_JonesWorkstreamAlwaysShow.ts";
import JonesMigration0196 from "./Migrations/196_JonesThreadChecklists.ts";
import JonesMigration0197 from "./Migrations/197_JonesIngressProvenanceThreadIndex.ts";
import JonesMigration0198 from "./Migrations/198_JonesRemoteDelegationTaskIndex.ts";
import JonesMigration0199 from "./Migrations/199_JonesThreadChecklistsMulti.ts";
import JonesMigration0200 from "./Migrations/200_JonesWorkstreamDescriptions.ts";
import JonesMigration0201 from "./Migrations/201_JonesReactiveAccountLimits.ts";
import JonesMigration0202 from "./Migrations/202_JonesSidebarProfiles.ts";
import JonesMigration0205 from "./Migrations/205_JonesRemoteDelegationKeyIndexes.ts";
import JonesMigration0206 from "./Migrations/206_JonesDispatcherRecoveries.ts";
import JonesMigration0207 from "./Migrations/207_JonesDispatcherRuns.ts";
import JonesMigration0208 from "./Migrations/208_JonesScheduledTaskMainStatus.ts";
import JonesMigration0212 from "./Migrations/212_JonesClaudeBillingReadings.ts";
import JonesMigration0213 from "./Migrations/213_JonesClaudeAccountLinks.ts";
import JonesMigration0216 from "./Migrations/216_JonesSelfSettlementAnswers.ts";
import JonesMigration0217 from "./Migrations/217_JonesThreadChecklistDetails.ts";
import JonesMigration0218 from "./Migrations/218_JonesUnofferedClaudePrompts.ts";
import JonesMigration0219 from "./Migrations/219_JonesBulletproofTimers.ts";
import JonesMigration0221 from "./Migrations/221_JonesSidebarProfileIcons.ts";
import JonesMigration0222 from "./Migrations/222_JonesAnswerRecovery.ts";
import JonesMigration0223 from "./Migrations/223_JonesRefusedStarts.ts";
import JonesMigration0224 from "./Migrations/224_JonesThreadChecklistSubtasks.ts";
import JonesMigration0225 from "./Migrations/225_JonesErrorDesk.ts";
import JonesMigration0226 from "./Migrations/226_JonesErrorDeskFixes.ts";
import JonesMigration0227 from "./Migrations/227_JonesErrorDeskFixers.ts";
import JonesMigration0228 from "./Migrations/228_JonesCodexGoalRestarts.ts";
import JonesMigration0229 from "./Migrations/229_JonesMessageAccountChoices.ts";

export const jonesMigrationEntries = [
  [1, "WorktreeOwnershipLeases", JonesMigration0001],
  [2, "ProjectionThreadRuntimeIdentity", JonesMigration0002],
  [3, "NativeCreationIntents", JonesMigration0003],
  [4, "NativeCreationCommandIdentities", JonesMigration0004],
  [5, "WorkstreamsNativeAttempts", JonesMigration0005],
  [6, "WorkstreamsProviderEnrollments", JonesMigration0006],
  [100, "NativeCreationExecution", JonesMigration0100],
  [101, "NativeWorkspacePreparation", JonesMigration0101],
  [102, "ImportedHistoryChoices", JonesMigration0102],
  [103, "RuntimeStop", JonesMigration0103],
  [104, "DeletionAdmission", JonesMigration0104],
  [105, "UpstreamReferenceIsolation", JonesMigration0105],
  [106, "PlannedUpdateContinuity", JonesMigration0106],
  [107, "WorkstreamsSettlementProofs", JonesMigration0107],
  [108, "PhysicalProcessEvidence", JonesMigration0108],
  [109, "OrdinaryCheckoutLifecycle", JonesMigration0109],
  [110, "ThreadLookupIndexes", JonesMigration0110],
  [111, "ClientSettlementCommands", JonesMigration0111],
  [112, "ClientLaunchRequests", JonesMigration0112],
  [114, "SelfSettlementProjectItems", JonesMigration0114],
  [115, "ScheduledWebhookPendingRuns", JonesMigration0115],
  [116, "RemoteAdmission", JonesMigration0116],
  [117, "RemoteDelegationIntents", JonesMigration0117],
  [118, "RemoteAdmissionIntegration", JonesMigration0118],
  [119, "PeerEnvironmentLinks", JonesMigration0119],
  [120, "SettlementRestores", JonesMigration0120],
  [121, "RemoteTaskObservations", JonesMigration0121],
  [122, "ThreadLinks", JonesMigration0122],
  [123, "WorkspaceLifecycle", JonesMigration0123],
  [124, "TaskContinuations", JonesMigration0124],
  [129, "CodexFailover", JonesMigration0129],
  [130, "ThreadTitleRefinement", JonesMigration0130],
  [132, "OwnerSelections", JonesMigration0132],
  [133, "ThreadResultDependencies", JonesMigration0133],
  [134, "GoalContinuity", JonesMigration0134],
  [135, "IdleWorktreeAdmission", JonesMigration0135],
  [136, "WorkspaceProvenance", JonesMigration0136],
  [137, "NativeCreationLeaseRenewal", JonesMigration0137],
  [138, "WorkspaceRetirement", JonesMigration0138],
  [139, "ConversationWorkspace", JonesMigration0139],
  [140, "WorkstreamsNative", JonesMigration0140],
  [141, "WorkstreamsSourceEnrollments", JonesMigration0141],
  [142, "WorkstreamsRollupAttempts", JonesMigration0142],
  [143, "WorkstreamsPeerSessionPins", JonesMigration0143],
  [144, "WorkstreamsMemberBindings", JonesMigration0144],
  [145, "WorkstreamsForwardReceipts", JonesMigration0145],
  [146, "SettlementOriginRetention", JonesMigration0146],
  [147, "QueueHolds", JonesMigration0147],
  [148, "NativeExecutionProcessCustody", JonesMigration0148],
  [149, "OrdinaryCheckoutProcessCustody", JonesMigration0149],
  [150, "AuthSessionClientMetadata", JonesMigration0150],
  [151, "WorkspaceRuntimeUses", JonesMigration0151],
  [152, "PeerLinksAdoption", JonesMigration0152],
  [153, "PersonalWorkstreams", JonesMigration0153],
  [154, "StartRefusals", JonesMigration0154],
  [155, "PeerWakeObligations", JonesMigration0155],
  [156, "WorkspaceDutyLifetimes", JonesMigration0156],
  [157, "RemoteAdmissionReview", JonesMigration0157],
  [158, "WorkstreamAutoRoute", JonesMigration0158],
  [159, "WorkstreamLifecycleRevision", JonesMigration0159],
  [160, "WorkstreamSnooze", JonesMigration0160],
  [161, "WorkstreamNameIcons", JonesMigration0161],
  [162, "OrdinaryPreparation", JonesMigration0162],
  [163, "RemoteSendReceipts", JonesMigration0163],
  [164, "LegacyBootstrap", JonesMigration0164],
  [165, "RequestManagement", JonesMigration0165],
  [166, "TaskFolderTeardown", JonesMigration0166],
  [167, "WorkflowAgentJournal", JonesMigration0167],
  [168, "PersonalWorkstreamFleet", JonesMigration0168],
  [169, "PreparedStartCheckouts", JonesMigration0169],
  [170, "DiscardedSteerBatches", JonesMigration0170],
  [171, "WakeSteerOutcomes", JonesMigration0171],
  [172, "DelegatedLaunchFences", JonesMigration0172],
  [173, "TaskOwnedStops", JonesMigration0173],
  [174, "TaskStopAttempts", JonesMigration0174],
  [175, "ProjectRootRecovery", JonesMigration0175],
  [176, "AutoAccountBindings", JonesMigration0176],
  [177, "DirectRemoteChildSends", JonesMigration0177],
  [178, "RemoteAdmissionQuestionAnswers", JonesMigration0178],
  [179, "ThreadLinkMirrorRevision", JonesMigration0179],
  [180, "PeerLinkSourceReadGrants", JonesMigration0180],
  [181, "SlotPools", JonesMigration0181],
  [182, "WorkstreamRoutedUnseen", JonesMigration0182],
  [183, "UserResponseRequestCancellations", JonesMigration0183],
  [184, "WorktreePublish", JonesMigration0184],
  [185, "DispatcherSlots", JonesMigration0185],
  [186, "IngressProvenanceGuardHolds", JonesMigration0186],
  [187, "AccountRoutingPolicies", JonesMigration0187],
  [188, "AccountRoutingProvenance", JonesMigration0188],
  [189, "DispatcherFailover", JonesMigration0189],
  [190, "UsageLimitRecovery", JonesMigration0190],
  [191, "HistoryMirrorControlPlane", JonesMigration0191],
  [192, "UnreleasedWorkspaceClaims", JonesMigration0192],
  [193, "LinkedSendOrigins", JonesMigration0193],
  [194, "LinkedSendRejections", JonesMigration0194],
  [195, "WorkstreamAlwaysShow", JonesMigration0195],
  [196, "ThreadChecklists", JonesMigration0196],
  [197, "IngressProvenanceThreadIndex", JonesMigration0197],
  [198, "RemoteDelegationTaskIndex", JonesMigration0198],
  [199, "ThreadChecklistsMulti", JonesMigration0199],
  [200, "WorkstreamDescriptions", JonesMigration0200],
  [201, "ReactiveAccountLimits", JonesMigration0201],
  [202, "SidebarProfiles", JonesMigration0202],
  [205, "RemoteDelegationKeyIndexes", JonesMigration0205],
  [206, "DispatcherRecoveries", JonesMigration0206],
  [207, "DispatcherRuns", JonesMigration0207],
  [208, "ScheduledTaskMainStatus", JonesMigration0208],
  [212, "ClaudeBillingReadings", JonesMigration0212],
  [213, "ClaudeAccountLinks", JonesMigration0213],
  [216, "SelfSettlementAnswers", JonesMigration0216],
  [217, "ThreadChecklistDetails", JonesMigration0217],
  [218, "UnofferedClaudePrompts", JonesMigration0218],
  [219, "BulletproofTimers", JonesMigration0219],
  [221, "SidebarProfileIcons", JonesMigration0221],
  [222, "AnswerRecovery", JonesMigration0222],
  [223, "RefusedStarts", JonesMigration0223],
  [224, "ThreadChecklistSubtasks", JonesMigration0224],
  [225, "ErrorDesk", JonesMigration0225],
  [226, "ErrorDeskFixes", JonesMigration0226],
  [227, "ErrorDeskFixers", JonesMigration0227],
  [228, "CodexGoalRestarts", JonesMigration0228],
  [229, "MessageAccountChoices", JonesMigration0229],
] as const;

export const runMigrations = Effect.fn("JonesMigrations.runMigrations")(function* () {
  const jonesMigrations = yield* runJonesMigrations(jonesMigrationEntries);
  if (jonesMigrations.length > 0) {
    yield* Effect.log("Jones migrations ran successfully").pipe(
      Effect.annotateLogs({ migrations: jonesMigrations.map(([id, name]) => `${id}_${name}`) }),
    );
  }
});
