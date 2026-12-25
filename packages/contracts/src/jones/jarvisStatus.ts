import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId } from "../baseSchemas.ts";

export const DESKTOP_JARVIS_STATUS_CHANNELS = {
  getStatus: "desktop:jarvis:get-status",
  statusChanged: "desktop:jarvis:status-changed",
  control: "desktop:jarvis:control",
} as const;

export const JARVIS_CAPTURE_STATES = [
  "starting",
  "ready",
  "recording",
  "busy",
  "muted",
  "held",
  "off",
] as const;

export const JarvisCaptureStateSchema = Schema.Literals(JARVIS_CAPTURE_STATES);
export type JarvisCaptureState = typeof JarvisCaptureStateSchema.Type;

export const JarvisAvailabilitySchema = Schema.Literals(["connected", "offline", "unsupported"]);
export type JarvisAvailability = typeof JarvisAvailabilitySchema.Type;

// Keep these values in sync with Voice Control Plane's closed DeliveryCode enum.
const JARVIS_DELIVERY_CODES = [
  "transcription_failed",
  "upload_unknown",
  "screenshot_stage_failed",
  "broker_failed",
  "broker_unknown",
  "no_dispatcher_reachable",
  "dispatcher_needs_setup",
  "dispatcher_needs_reset",
  "dispatcher_needs_checkout",
  "upload_failed_before_send",
  "dispatch_rejected",
  "dispatch_outcome_unknown",
  "delivered",
  "review_held",
  "review_blocked",
  "review_closed",
  "delivery_pending",
  "transcript_held",
  "transcript_mode_held",
  "transcript_markers_held",
  "turn_held",
  "queue_full",
  "capture_expired",
  "lifecycle_failed",
] as const;

export const JarvisDeliveryCodeSchema = Schema.Literals(JARVIS_DELIVERY_CODES);
export type JarvisDeliveryCode = typeof JarvisDeliveryCodeSchema.Type;

const JARVIS_DISPATCHER_TARGET_ID_MAX_CHARS = 256;
// Bounded, trimmed and non-empty, with no control characters.
const dispatcherTargetIdChecks = [
  Schema.isTrimmed(),
  Schema.isMaxLength(JARVIS_DISPATCHER_TARGET_ID_MAX_CHARS),
  Schema.isPattern(/^[^\u0000-\u001f\u007f]+$/),
] as const;

/** The Dispatcher thread that received the original delivery, as Voice Control Plane recorded it. */
export const JarvisDispatcherTargetSchema = Schema.Struct({
  environmentId: EnvironmentId.check(...dispatcherTargetIdChecks),
  threadId: ThreadId.check(...dispatcherTargetIdChecks),
});
export type JarvisDispatcherTarget = typeof JarvisDispatcherTargetSchema.Type;

export const JarvisDeliverySnapshotSchema = Schema.Struct({
  captureId: Schema.String,
  code: JarvisDeliveryCodeSchema,
  retryAllowed: Schema.Boolean,
  dispatcherTarget: Schema.optionalKey(JarvisDispatcherTargetSchema),
});
export type JarvisDeliverySnapshot = typeof JarvisDeliverySnapshotSchema.Type;
export type JarvisDeliveryBadge = "amber" | "red" | null;

const deliveryDetails = {
  transcription_failed: ["red", "Transcription failed. Record again."],
  upload_unknown: ["amber", "Transcription upload unconfirmed. Check the provider."],
  screenshot_stage_failed: ["red", "Screenshot staging failed. Retake the capture."],
  broker_failed: ["red", "Broker could not accept or send the prompt."],
  broker_unknown: ["amber", "Broker intake unconfirmed. Check status."],
  no_dispatcher_reachable: ["red", "All Dispatcher hosts are offline."],
  dispatcher_needs_setup: ["red", "Dispatcher needs setup. Check slot and destination access."],
  dispatcher_needs_reset: ["red", "Recover the Dispatcher slot in Jones Code."],
  dispatcher_needs_checkout: ["red", "Dispatcher checkout unavailable. Restore the checkout."],
  upload_failed_before_send: ["red", "Screenshot upload failed before send."],
  dispatch_rejected: ["red", "Jones Code rejected the dispatch. Inspect the Dispatcher slot."],
  dispatch_outcome_unknown: ["amber", "Dispatcher outcome unknown. Reconcile the original send."],
  delivered: [null, "Delivered to Jones Code."],
  review_held: [null, "Waiting for prompt review."],
  review_blocked: ["amber", "Prompt review blocked. Inspect the draft."],
  review_closed: [null, "Review closed without a send."],
  delivery_pending: [null, "Awaiting delivery confirmation. Check status."],
  transcript_held: ["amber", "Wake word missing from one or both ends. Record again."],
  transcript_mode_held: [
    "amber",
    "Superwhisper mode or model changed. Restore it and record again.",
  ],
  transcript_markers_held: ["amber", "Formatting left a wake word in the prompt. Record again."],
  turn_held: ["amber", "Prompt held. Clarify or repeat the command."],
  queue_full: ["red", "Capture queue full. Wait and record again."],
  capture_expired: ["red", "Capture expired before send. Record again."],
  lifecycle_failed: ["red", "Capture processing stopped. Check Jarvis status."],
} satisfies Record<JarvisDeliveryCode, readonly [JarvisDeliveryBadge, string]>;

export function resolveJarvisDeliveryBadge(
  delivery: JarvisDeliverySnapshot | null | undefined,
): JarvisDeliveryBadge {
  return delivery ? (deliveryDetails[delivery.code]?.[0] ?? null) : null;
}

/**
 * How a held delivery relates to a Dispatcher thread:
 * - `dispatched`: a Dispatcher thread was chosen for the send, so its absence is worth stating.
 * - `routing`: the alert arose while routing toward a Dispatcher, which may not have been chosen.
 * - `none`: local capture, transcription or queue work that never reached a Dispatcher.
 */
export type JarvisDispatcherStage = "dispatched" | "routing" | "none";

const dispatcherStages: Partial<Record<JarvisDeliveryCode, JarvisDispatcherStage>> = {
  dispatch_outcome_unknown: "dispatched",
  dispatch_rejected: "dispatched",
  dispatcher_needs_setup: "dispatched",
  dispatcher_needs_reset: "dispatched",
  dispatcher_needs_checkout: "dispatched",
  no_dispatcher_reachable: "routing",
  broker_failed: "routing",
  broker_unknown: "routing",
  review_blocked: "routing",
};

export function resolveJarvisDispatcherStage(code: JarvisDeliveryCode): JarvisDispatcherStage {
  return dispatcherStages[code] ?? "none";
}

export function describeJarvisDeliveryReason(code: JarvisDeliveryCode): string {
  return deliveryDetails[code][1];
}

export const JarvisStatusSnapshotSchema = Schema.Struct({
  availability: JarvisAvailabilitySchema,
  captureState: Schema.NullOr(JarvisCaptureStateSchema),
  activeCaptureId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  lastDelivery: Schema.optionalKey(Schema.NullOr(JarvisDeliverySnapshotSchema)),
  /** Whether Jarvis can save a missed-phrase report now. Absent on versions without the command. */
  missedReportAvailable: Schema.optionalKey(Schema.Boolean),
});
export type JarvisStatusSnapshot = typeof JarvisStatusSnapshotSchema.Type;

export function sameJarvisStatus(
  a: JarvisStatusSnapshot | null,
  b: JarvisStatusSnapshot | null,
): boolean {
  return (
    a?.availability === b?.availability &&
    a?.captureState === b?.captureState &&
    a?.activeCaptureId === b?.activeCaptureId &&
    a?.missedReportAvailable === b?.missedReportAvailable &&
    a?.lastDelivery?.captureId === b?.lastDelivery?.captureId &&
    a?.lastDelivery?.code === b?.lastDelivery?.code &&
    a?.lastDelivery?.retryAllowed === b?.lastDelivery?.retryAllowed &&
    a?.lastDelivery?.dispatcherTarget?.environmentId ===
      b?.lastDelivery?.dispatcherTarget?.environmentId &&
    a?.lastDelivery?.dispatcherTarget?.threadId === b?.lastDelivery?.dispatcherTarget?.threadId
  );
}

const JARVIS_CONTROL_ACTIONS = [
  "pause",
  "resume",
  "cancel",
  "off",
  "start",
  "report_missed",
] as const;
export const JarvisControlActionSchema = Schema.Literals(JARVIS_CONTROL_ACTIONS);

export const JarvisControlRequestSchema = Schema.Struct({
  action: JarvisControlActionSchema,
  captureId: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type JarvisControlRequest = typeof JarvisControlRequestSchema.Type;

export const JarvisControlOutcomeSchema = Schema.Literals([
  "applied",
  "rejected",
  "unknown",
  "unsupported",
]);
export type JarvisControlOutcome = typeof JarvisControlOutcomeSchema.Type;

const JARVIS_HEARD_TEXT_MAX_CHARS = 64;
// Jarvis counts Unicode characters, so an emoji is one here rather than two UTF-16 units.
const JarvisHeardTextSchema = Schema.String.check(
  Schema.makeFilter((text) => Array.from(text).length <= JARVIS_HEARD_TEXT_MAX_CHARS, {
    expected: `at most ${JARVIS_HEARD_TEXT_MAX_CHARS} characters`,
  }),
);

/**
 * What Jarvis kept and thought it heard, closest first. The heard text is private speech: show it
 * to the owner, and never log, store or send it anywhere else.
 */
export const JarvisMissedReportSchema = Schema.Struct({
  id: Schema.String.check(Schema.isUUID()),
  seconds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 120 })),
  heard: Schema.Array(JarvisHeardTextSchema).check(Schema.isMaxLength(5)),
});
export type JarvisMissedReport = typeof JarvisMissedReportSchema.Type;

export const JarvisMissedReasonSchema = Schema.Literals([
  "history_off",
  "nothing_recorded",
  "storage_full",
]);
export type JarvisMissedReason = typeof JarvisMissedReasonSchema.Type;

export const JarvisControlResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  outcome: JarvisControlOutcomeSchema,
  status: JarvisStatusSnapshotSchema,
  /** Present only when `report_missed` applied. */
  missedReport: Schema.optionalKey(JarvisMissedReportSchema),
  /** Present only when Jarvis refused `report_missed`. */
  missedReason: Schema.optionalKey(JarvisMissedReasonSchema),
});
export type JarvisControlResult = typeof JarvisControlResultSchema.Type;

export type JarvisPillState = "off" | "ready" | "recording";

export function resolveJarvisPillState(status: JarvisStatusSnapshot | null): JarvisPillState {
  if (status === null || status.availability !== "connected") return "off";
  if (status.captureState === "recording") return "recording";
  if (status.captureState === "ready" || status.captureState === "busy") return "ready";
  return "off";
}

export interface DesktopJarvisStatusBridge {
  getStatus: () => Promise<JarvisStatusSnapshot>;
  onStatusChanged: (listener: (status: JarvisStatusSnapshot) => void) => () => void;
  control?: (request: JarvisControlRequest) => Promise<JarvisControlResult>;
}
