import { MAX_THREAD_TOOL_ID_LENGTH } from "./threadToolIds.ts";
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
  listLosses: "desktop:superwhisper:list-losses",
  forgetLosses: "desktop:superwhisper:forget-losses",
  settleInterrupted: "desktop:superwhisper:settle-interrupted",
  event: "desktop:superwhisper:event",
} as const;

export const SuperwhisperArmIdSchema = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
export type SuperwhisperArmId = typeof SuperwhisperArmIdSchema.Type;

export const SuperwhisperDeliveryIdSchema = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
export type SuperwhisperDeliveryId = typeof SuperwhisperDeliveryIdSchema.Type;

export const SuperwhisperModeProfileSchema = Schema.Literals(["auto", "formatted", "raw"]);
export type SuperwhisperModeProfile = typeof SuperwhisperModeProfileSchema.Type;

// Some providers use the whole question text as its id, so these are compared exactly, never trimmed.
const RequestScopedId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));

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
    threadId: TrimmedNonEmptyString.check(Schema.isMaxLength(MAX_THREAD_TOOL_ID_LENGTH)),
    label: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
  }),
  // Send this kind only to a desktop that reports `questionTargets`; an older one rejects it.
  Schema.Struct({
    kind: Schema.Literal("question"),
    environmentId: EnvironmentId,
    threadId: TrimmedNonEmptyString.check(Schema.isMaxLength(MAX_THREAD_TOOL_ID_LENGTH)),
    requestId: RequestScopedId,
    /** The question the capture started on. Later ones are the client's marks. */
    questionId: RequestScopedId,
    label: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
  }),
]);
export type SuperwhisperTarget = typeof SuperwhisperTargetSchema.Type;
export type SuperwhisperQuestionTarget = Extract<SuperwhisperTarget, { kind: "question" }>;

/** One capture per key. A question capture belongs to its whole request, not to one question. */
export function getSuperwhisperTargetKey(target: SuperwhisperTarget): string {
  switch (target.kind) {
    case "draft":
      return `draft:${target.draftId}`;
    case "thread":
      return `thread:${target.environmentId}:${target.threadId}`;
    case "question":
      return `question:${JSON.stringify([target.environmentId, target.threadId, target.requestId])}`;
  }
}

/** Whether a key from `getSuperwhisperTargetKey` is for the message box or a question of its thread. */
export function isSuperwhisperKeyInThread(key: string, target: SuperwhisperTarget): boolean {
  if (target.kind === "draft") return key === getSuperwhisperTargetKey(target);
  const { environmentId, threadId } = target;
  const questions = `question:${JSON.stringify([environmentId, threadId]).slice(0, -1)},`;
  return key === `thread:${environmentId}:${threadId}` || key.startsWith(questions);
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

/**
 * Every way a capture can end without its words reaching the app. A `fault` is only a loss when the
 * recording had audio, and so is an `unknown`, which may have been meant. `needs_owner` needs a
 * person. `expected` is never recorded.
 */
const SUPERWHISPER_FAILURES = {
  // Superwhisper also deletes the folder when its own user cancels, which looks the same.
  recording_folder_missing: "unknown",
  recording_folder_changed: "fault",
  recording_file_invalid: "fault",
  recording_unverified: "fault",
  recording_unclear_after_sleep: "fault",
  recording_stalled: "fault",
  setup_timed_out: "fault",
  app_closed: "fault",
  delivery_unacknowledged: "fault",
  recordings_folder_unavailable: "needs_owner",
  macos_access_missing: "needs_owner",
  no_recording_started: "expected",
  cancelled_by_person: "expected",
  cancelled_before_audio: "expected",
  failed_before_audio: "expected",
  recording_taken: "expected",
} as const;
export type SuperwhisperFailureCode = keyof typeof SUPERWHISPER_FAILURES;
export const SuperwhisperFailureCodeSchema = Schema.Literals(
  Object.keys(SUPERWHISPER_FAILURES) as ReadonlyArray<SuperwhisperFailureCode>,
);
export const isSuperwhisperFailureCode = Schema.is(SuperwhisperFailureCodeSchema);

/** What the Error Desk records this ending as, or null when nothing was lost. */
export function superwhisperLossVerdict(code: SuperwhisperFailureCode, hadAudio: boolean) {
  const verdict = SUPERWHISPER_FAILURES[code];
  if (verdict === "expected") return null;
  return verdict === "needs_owner" || hadAudio ? verdict : null;
}

export const SuperwhisperCapturePhaseSchema = Schema.Literals([
  "setup",
  "waiting",
  "recording",
  "transcribing",
  "delivering",
]);
export type SuperwhisperCapturePhase = typeof SuperwhisperCapturePhaseSchema.Type;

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
  /** Why it ended, or on an `armed` update what the owner should know while it waits. */
  reason: Schema.NullOr(Schema.String),
  /** Why it ended without its words. Absent otherwise, and on older desktops. */
  failureCode: Schema.optional(SuperwhisperFailureCodeSchema),
});
export type SuperwhisperArmStatus = typeof SuperwhisperArmStatusSchema.Type;

export const SuperwhisperStatusSchema = Schema.Struct({
  supported: Schema.Boolean,
  root: SuperwhisperRootResolutionSchema,
  activeArms: Schema.Array(SuperwhisperArmStatusSchema),
  /** Absent on a desktop that cannot capture for a question. */
  questionTargets: Schema.optional(Schema.Boolean),
});
export type SuperwhisperStatus = typeof SuperwhisperStatusSchema.Type;

const SuperwhisperRecordingIdentitySchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(128),
);

export const SuperwhisperArmRequestSchema = Schema.Struct({
  target: SuperwhisperTargetSchema,
  modeProfile: Schema.optional(SuperwhisperModeProfileSchema),
  /** When supplied, this arm can only take the recording returned by the desktop check. */
  recordingIdentity: Schema.optional(SuperwhisperRecordingIdentitySchema),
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
  /**
   * A recording is running or being transcribed. Another capture may already hold it or wait for
   * it; a new capture then gets the next recording.
   */
  available: Schema.Boolean,
  /**
   * It has stopped, and only its formatted text is missing. Superwhisper shows that 2 to 5 s after
   * the stop, so false can also mean that it is not known yet. Without AI formatting it is never
   * true: the recording is then finished. Absent on older desktops.
   */
  stopped: Schema.optional(Schema.Boolean),
  /** An earlier capture has it or gets it first. Absent on older desktops. */
  taken: Schema.optional(Schema.Boolean),
  /** A desktop-issued reference to the observed recording, valid only on that desktop. */
  recordingIdentity: Schema.optional(SuperwhisperRecordingIdentitySchema),
});
export type SuperwhisperRecordingCheck = typeof SuperwhisperRecordingCheckSchema.Type;

/** A capture whose words were lost, without its words, its title or its folder. */
export const SuperwhisperLossSchema = Schema.Struct({
  captureId: SuperwhisperArmIdSchema,
  /** Null for a draft that never said which computer it is for. */
  environmentId: Schema.NullOr(EnvironmentId),
  /** Null for a draft. */
  threadId: Schema.NullOr(Schema.String),
  draftId: Schema.NullOr(Schema.String),
  failureCode: SuperwhisperFailureCodeSchema,
  phase: SuperwhisperCapturePhaseSchema,
  hadAudio: Schema.Boolean,
  ageMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Set once its words were handed to the app, which names the message they would be in. */
  deliveryId: Schema.NullOr(SuperwhisperDeliveryIdSchema),
  /** The desktop build that lost it, which can differ from its server's. */
  appVersion: Schema.NullOr(Schema.String),
});
export type SuperwhisperLoss = typeof SuperwhisperLossSchema.Type;

export const SuperwhisperForgetLossesRequestSchema = Schema.Struct({
  captureIds: Schema.Array(SuperwhisperArmIdSchema),
});
export type SuperwhisperForgetLossesRequest = typeof SuperwhisperForgetLossesRequestSchema.Type;

export const SuperwhisperSettleInterruptedRequestSchema = Schema.Struct({
  armId: SuperwhisperArmIdSchema,
  /** Null when the app still has its words. */
  failureCode: Schema.NullOr(SuperwhisperFailureCodeSchema),
});
export type SuperwhisperSettleInterruptedRequest =
  typeof SuperwhisperSettleInterruptedRequestSchema.Type;

export const SUPERWHISPER_TIMELINE_MAX_SEGMENTS = 10_000;
export const SUPERWHISPER_TIMELINE_MAX_SEGMENT_CHARS = 256;

const TimelineMs = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

/** The raw words in spoken order, timed from the start of the recording. */
export const SuperwhisperTimelineSchema = Schema.Struct({
  /** Estimated wall-clock start of the recording, in epoch milliseconds. */
  recordingStartedAtMs: TimelineMs,
  segments: Schema.Array(
    Schema.Struct({
      text: Schema.String.check(Schema.isMaxLength(SUPERWHISPER_TIMELINE_MAX_SEGMENT_CHARS)),
      startMs: TimelineMs,
      endMs: TimelineMs,
    }),
  ).check(Schema.isMaxLength(SUPERWHISPER_TIMELINE_MAX_SEGMENTS)),
});
export type SuperwhisperTimeline = typeof SuperwhisperTimelineSchema.Type;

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
  /** Absent or null when the recording's word timing is missing or cannot be trusted. */
  timeline: Schema.optional(Schema.NullOr(SuperwhisperTimelineSchema)),
  /** Wall-clock end of the audio, in epoch milliseconds. */
  recordingEndedAtMs: Schema.optional(Schema.NullOr(Schema.Finite)),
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
  /** Lost captures to report to the server that owns them. These three are absent on older desktops. */
  readonly listLosses?: () => Promise<ReadonlyArray<SuperwhisperLoss>>;
  /** Called once that server has them. */
  readonly forgetLosses?: (input: SuperwhisperForgetLossesRequest) => Promise<void>;
  /** Says what became of a capture that the last run of the app did not finish. */
  readonly settleInterrupted?: (input: SuperwhisperSettleInterruptedRequest) => Promise<void>;
  readonly onEvent: (listener: (event: SuperwhisperEvent) => void) => () => void;
}
