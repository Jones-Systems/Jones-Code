import {
  DESKTOP_SUPERWHISPER_CHANNELS as channels,
  SuperwhisperAckDeliveryRequestSchema,
  SuperwhisperAckDeliveryResultSchema,
  SuperwhisperArmRequestSchema,
  SuperwhisperArmStatusSchema,
  SuperwhisperCancelRequestSchema,
  SuperwhisperCancelResultSchema,
  SuperwhisperDeliveryPayloadSchema,
  SuperwhisperForgetLossesRequestSchema,
  SuperwhisperLossSchema,
  SuperwhisperRecordingCheckSchema,
  SuperwhisperRootResolutionSchema,
  SuperwhisperSetRootOverrideRequestSchema,
  SuperwhisperSettleInterruptedRequestSchema,
  SuperwhisperStatusSchema,
} from "@t3tools/contracts/jones/superwhisper";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopIpc from "../../ipc/DesktopIpc.ts";
import { DesktopSuperwhisperService } from "./DesktopSuperwhisperService.ts";

export const methods = [
  DesktopIpc.makeIpcMethod({
    channel: channels.getStatus,
    payload: Schema.Void,
    result: SuperwhisperStatusSchema,
    handler: () => Effect.flatMap(DesktopSuperwhisperService, (service) => service.getStatus),
  }),
  DesktopIpc.makeIpcMethod({
    channel: channels.arm,
    payload: SuperwhisperArmRequestSchema,
    result: SuperwhisperArmStatusSchema,
    handler: (input) => Effect.flatMap(DesktopSuperwhisperService, (service) => service.arm(input)),
  }),
  DesktopIpc.makeIpcMethod({
    channel: channels.cancel,
    payload: SuperwhisperCancelRequestSchema,
    result: SuperwhisperCancelResultSchema,
    handler: (input) =>
      Effect.flatMap(DesktopSuperwhisperService, (service) => service.cancel(input)),
  }),
  DesktopIpc.makeIpcMethod({
    channel: channels.listActiveArms,
    payload: Schema.Void,
    result: Schema.Array(SuperwhisperArmStatusSchema),
    handler: () => Effect.flatMap(DesktopSuperwhisperService, (service) => service.listActiveArms),
  }),
  DesktopIpc.makeIpcMethod({
    channel: channels.listPendingDeliveries,
    payload: Schema.Void,
    result: Schema.Array(SuperwhisperDeliveryPayloadSchema),
    handler: () =>
      Effect.flatMap(DesktopSuperwhisperService, (service) => service.listPendingDeliveries),
  }),
  DesktopIpc.makeIpcMethod({
    channel: channels.acknowledgeDelivery,
    payload: SuperwhisperAckDeliveryRequestSchema,
    result: SuperwhisperAckDeliveryResultSchema,
    handler: (input) =>
      Effect.flatMap(DesktopSuperwhisperService, (service) => service.acknowledgeDelivery(input)),
  }),
  DesktopIpc.makeIpcMethod({
    channel: channels.setRootOverride,
    payload: SuperwhisperSetRootOverrideRequestSchema,
    result: SuperwhisperRootResolutionSchema,
    handler: (input) =>
      Effect.flatMap(DesktopSuperwhisperService, (service) => service.setRootOverride(input)),
  }),
  DesktopIpc.makeIpcMethod({
    channel: channels.detectRecording,
    payload: Schema.Void,
    result: SuperwhisperRecordingCheckSchema,
    handler: () => Effect.flatMap(DesktopSuperwhisperService, (service) => service.detectRecording),
  }),
  DesktopIpc.makeIpcMethod({
    channel: channels.listLosses,
    payload: Schema.Void,
    result: Schema.Array(SuperwhisperLossSchema),
    handler: () => Effect.flatMap(DesktopSuperwhisperService, (service) => service.listLosses),
  }),
  DesktopIpc.makeIpcMethod({
    channel: channels.forgetLosses,
    payload: SuperwhisperForgetLossesRequestSchema,
    result: Schema.Void,
    handler: (input) =>
      Effect.flatMap(DesktopSuperwhisperService, (service) => service.forgetLosses(input)),
  }),
  DesktopIpc.makeIpcMethod({
    channel: channels.settleInterrupted,
    payload: SuperwhisperSettleInterruptedRequestSchema,
    result: Schema.Void,
    handler: (input) =>
      Effect.flatMap(DesktopSuperwhisperService, (service) => service.settleInterrupted(input)),
  }),
] as const;
