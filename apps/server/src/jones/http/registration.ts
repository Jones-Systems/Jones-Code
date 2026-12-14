import * as ThreadMetadataReads from "../orchestration/threadMetadataReads.ts";
import * as ProjectionStoreV2 from "../../orchestration-v2/ProjectionStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as WorkQueueMetadataService from "../workQueueMetadata/WorkQueueMetadataService.ts";
import { workQueueMetadataHttpApiLayer } from "../workQueueMetadata/http.ts";
import * as SettlementOrigins from "../settlementOrigins/SettlementOrigins.ts";
import { settlementOriginsHttpApiLayer } from "../settlementOrigins/http.ts";
import * as SettlementRestore from "../settlementRestore/SettlementRestore.ts";
import { settlementRestoreHttpApiLayer } from "../settlementRestore/http.ts";
import * as Layer from "effect/Layer";
import { conversationLibraryHttpApiLayer } from "../../conversations/http.ts";
import * as HostStatus from "../../hostStatus/HostStatus.ts";
import { hostStatusHttpApiLayer as hostStatusHandlers } from "../../hostStatus/http.ts";
import * as VoiceReview from "../../voiceReview/bridge.ts";
import {
  voiceReviewHttpApiLayer,
  voiceReviewResponseHeadersLayer,
} from "../../voiceReview/http.ts";
import * as AgentWorkstreams from "../workstreams/personal/agentService.ts";
import * as PersonalWorkstreamsBearerHttp from "../workstreams/personal/bearerHttp.ts";
import * as TokenAccountingService from "../../tokenAccounting/TokenAccountingService.ts";
import { makeRuntimeReader } from "../../tokenAccounting/RuntimeReader.ts";
import * as WorkspaceSnapshot from "../workspaceInspection/snapshotHttp.ts";
import * as WorkspaceInspection from "../workspaceInspection/WorkspaceInspection.ts";
import * as WorktreePublishRegistration from "../worktreePublish/registration.ts";
import * as HistoryMirrorHttp from "../historyMirror/http.ts";
import * as UiVariationsHttp from "../uiVariations/http.ts";

const workspaceSnapshotRouteLayer = WorkspaceSnapshot.routeLayer.pipe(
  Layer.provide(WorkspaceInspection.layer),
);

// Also registers the personal Workstreams bearer routes, keeping the server.ts pipe within its limit.
export const provideConversationAndVoiceReview = <A, E, R>(api: Layer.Layer<A, E, R>) =>
  api.pipe(
    Layer.provide(WorktreePublishRegistration.routeLayer),
    Layer.provide(WorktreePublishRegistration.reconcileLayer),
    Layer.provide(workspaceSnapshotRouteLayer),
    Layer.provide(HistoryMirrorHttp.routeLayer),
    Layer.provide(UiVariationsHttp.routeLayer),
    Layer.provide(PersonalWorkstreamsBearerHttp.layer.pipe(Layer.provide(AgentWorkstreams.layer))),
    Layer.provide(voiceReviewResponseHeadersLayer),
    Layer.provide(settlementOriginsHttpApiLayer.pipe(Layer.provide(SettlementOrigins.layer))),
    Layer.provide(SettlementOrigins.retentionLayer),
    Layer.provide(
      settlementRestoreHttpApiLayer.pipe(
        Layer.provide(SettlementRestore.layer.pipe(Layer.provide(ProjectionStoreV2.layer))),
      ),
    ),
    Layer.provide(
      workQueueMetadataHttpApiLayer.pipe(Layer.provide(WorkQueueMetadataService.layer)),
    ),
    Layer.provide(conversationLibraryHttpApiLayer),
    Layer.provide(
      voiceReviewHttpApiLayer.pipe(
        Layer.provide(
          VoiceReview.layer.pipe(
            Layer.provide(
              VoiceReview.dependenciesLayerLive.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    ProjectionStoreV2.layer,
                    ThreadMetadataReads.layer,
                    ServerEnvironment.layerIdentity,
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );

export const hostStatusHttpApiLayer = hostStatusHandlers.pipe(Layer.provide(HostStatus.layer));

export const tokenAccountingLayer = Layer.suspend(() =>
  TokenAccountingService.layerWithReader(makeRuntimeReader(process.env)),
);

export {
  routeLayer as previewCompanionRouteLayer,
  servicesLayer as previewCompanionServicesLayer,
} from "../previewCompanion/registration.ts";
export { previewCompanionHttpApiLayer } from "../previewCompanion/http.ts";

export {
  remoteAdmissionHttpApiLayer,
  remoteAdmissionReviewHttpApiLayer,
} from "../remoteAdmissionIntegration/http.ts";
export { requestManagementHttpApiLayer } from "../remoteAdmissionIntegration/requestManagementHttp.ts";
export { resumeLayer as remoteAdmissionResumeLayer } from "../remoteAdmissionIntegration/registration.ts";
