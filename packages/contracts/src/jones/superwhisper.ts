import * as Schema from "effect/Schema";
import { EnvironmentId, TrimmedNonEmptyString } from "../baseSchemas.ts";

export const DESKTOP_SUPERWHISPER_CHANNELS = {
  getStatus: "desktop:superwhisper:get-status",
  arm: "desktop:superwhisper:arm",
  cancel: "desktop:superwhisper:cancel",
  listActiveArms: "desktop:superwhisper:list-active-arms",
  listPendingDeliveries: "desktop:superwhisper:list-pending-deliveries",
  acknowledgeDelivery: "desktop:superwhisper:acknowledge-delivery",
  setRootOverride: "desktop:superwhisper:set-root-override",
  detectRecording: "desktop:superwhisper:detect-recording",
  event: "desktop:superwhisper:event",
} as const;

export const SuperwhisperArmIdSchema = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
export type SuperwhisperArmId = typeof SuperwhisperArmIdSchema.Type;

export const SuperwhisperDeliveryIdSchema = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
export type SuperwhisperDeliveryId = typeof SuperwhisperDeliveryIdSchema.Type;

export const SuperwhisperModeProfileSchema = Schema.Literals(["auto", "formatted", "raw"]);
export type SuperwhisperModeProfile = typeof SuperwhisperModeProfileSchema.Type;

export const SuperwhisperTargetSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("draft"),
    draftId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    environmentId: Schema.optional(EnvironmentId),
    label: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
  }),
  Schema.Struct({
    kind: Schema.Literal("thread"),
    environmentId: EnvironmentId,
    threadId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    label: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
  }),
]);
export type SuperwhisperTarget = typeof SuperwhisperTargetSchema.Type;

export function getSuperwhisperTargetKey(target: SuperwhisperTarget): string {
  return target.kind === "draft"
    ? `draft:${target.draftId}`
    : `thread:${target.environmentId}:${target.threadId}`;
}

export const SuperwhisperArmStateSchema = Schema.Literals([
  "armed",
  "bound",
  "stabilizing",
  "delivering",
  "delivered",
  "cancelled",
  "expired",
  "held",
]);
export type SuperwhisperArmState = typeof SuperwhisperArmStateSchema.Type;

export const SuperwhisperRootStatusSchema = Schema.Literals([
  "ready",
  "missing",
  "ambiguous",
  "unsupported",
]);
export type SuperwhisperRootStatus = typeof SuperwhisperRootStatusSchema.Type;

export const SuperwhisperRootResolutionSchema = Schema.Struct({
  status: SuperwhisperRootStatusSchema,
  recordingsDir: Schema.NullOr(Schema.String),
  overrideDir: Schema.NullOr(Schema.String),
  candidates: Schema.Array(Schema.String),
  message: Schema.NullOr(Schema.String),
});
export type SuperwhisperRootResolution = typeof SuperwhisperRootResolutionSchema.Type;

export const SuperwhisperArmStatusSchema = Schema.Struct({
  armId: SuperwhisperArmIdSchema,
  target: SuperwhisperTargetSchema,
  state: SuperwhisperArmStateSchema,
  modeProfile: SuperwhisperModeProfileSchema,
  armedAt: Schema.String,
  boundFolderId: Schema.NullOr(Schema.String),
  boundAt: Schema.NullOr(Schema.String),
  modeName: Schema.NullOr(Schema.String),
  languageModelName: Schema.NullOr(Schema.String),
  deliveryId: Schema.NullOr(SuperwhisperDeliveryIdSchema),
  reason: Schema.NullOr(Schema.String),
});
export type SuperwhisperArmStatus = typeof SuperwhisperArmStatusSchema.Type;

export const SuperwhisperStatusSchema = Schema.Struct({
  supported: Schema.Boolean,
  root: SuperwhisperRootResolutionSchema,
  activeArms: Schema.Array(SuperwhisperArmStatusSchema),
});
export type SuperwhisperStatus = typeof SuperwhisperStatusSchema.Type;

export const SuperwhisperArmRequestSchema = Schema.Struct({
  target: SuperwhisperTargetSchema,
  modeProfile: Schema.optional(SuperwhisperModeProfileSchema),
});
export type SuperwhisperArmRequest = typeof SuperwhisperArmRequestSchema.Type;

export const SuperwhisperCancelRequestSchema = Schema.Struct({
  armId: SuperwhisperArmIdSchema,
});
export type SuperwhisperCancelRequest = typeof SuperwhisperCancelRequestSchema.Type;

export const SuperwhisperCancelResultSchema = Schema.Struct({
  cancelled: Schema.Boolean,
  arm: Schema.NullOr(SuperwhisperArmStatusSchema),
});
export type SuperwhisperCancelResult = typeof SuperwhisperCancelResultSchema.Type;

export const SuperwhisperAckDeliveryRequestSchema = Schema.Struct({
  armId: SuperwhisperArmIdSchema,
  deliveryId: SuperwhisperDeliveryIdSchema,
});
export type SuperwhisperAckDeliveryRequest = typeof SuperwhisperAckDeliveryRequestSchema.Type;

export const SuperwhisperAckDeliveryResultSchema = Schema.Struct({
  acknowledged: Schema.Boolean,
});
export type SuperwhisperAckDeliveryResult = typeof SuperwhisperAckDeliveryResultSchema.Type;

export const SuperwhisperSetRootOverrideRequestSchema = Schema.Struct({
  recordingsDir: Schema.NullOr(Schema.String.check(Schema.isMaxLength(2048))),
});
export type SuperwhisperSetRootOverrideRequest =
  typeof SuperwhisperSetRootOverrideRequestSchema.Type;

export const SuperwhisperRecordingCheckSchema = Schema.Struct({
  /** A recording is running or being transcribed, and no capture owns it yet. */
  available: Schema.Boolean,
});
export type SuperwhisperRecordingCheck = typeof SuperwhisperRecordingCheckSchema.Type;

export const SuperwhisperDeliveryPayloadSchema = Schema.Struct({
  armId: SuperwhisperArmIdSchema,
  deliveryId: SuperwhisperDeliveryIdSchema,
  target: SuperwhisperTargetSchema,
  folderId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  text: Schema.String,
  rawText: Schema.String,
  usedLlmResult: Schema.Boolean,
  modeName: Schema.NullOr(Schema.String),
  languageModelName: Schema.NullOr(Schema.String),
  durationMs: Schema.NullOr(Schema.Number),
});
export type SuperwhisperDeliveryPayload = typeof SuperwhisperDeliveryPayloadSchema.Type;

export const SuperwhisperEventSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("arm-updated"),
    arm: SuperwhisperArmStatusSchema,
  }),
  Schema.Struct({
    type: Schema.Literal("delivery-ready"),
    delivery: SuperwhisperDeliveryPayloadSchema,
  }),
  Schema.Struct({
    type: Schema.Literal("arm-ended"),
    arm: SuperwhisperArmStatusSchema,
  }),
]);
export type SuperwhisperEvent = typeof SuperwhisperEventSchema.Type;

export interface DesktopSuperwhisperBridge {
  readonly getStatus: () => Promise<SuperwhisperStatus>;
  readonly arm: (input: SuperwhisperArmRequest) => Promise<SuperwhisperArmStatus>;
  readonly cancel: (input: SuperwhisperCancelRequest) => Promise<SuperwhisperCancelResult>;
  readonly listActiveArms: () => Promise<ReadonlyArray<SuperwhisperArmStatus>>;
  readonly listPendingDeliveries: () => Promise<ReadonlyArray<SuperwhisperDeliveryPayload>>;
  readonly acknowledgeDelivery: (
    input: SuperwhisperAckDeliveryRequest,
  ) => Promise<SuperwhisperAckDeliveryResult>;
  readonly setRootOverride: (
    input: SuperwhisperSetRootOverrideRequest,
  ) => Promise<SuperwhisperRootResolution>;
  /** Absent on desktop versions that cannot report a recording before it is captured. */
  readonly detectRecording?: () => Promise<SuperwhisperRecordingCheck>;
  readonly onEvent: (listener: (event: SuperwhisperEvent) => void) => () => void;
}
