import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { ThreadRegistryAssociation } from "./threadRegistry.ts";
import {
  ForwardCompatibleArray,
  ForwardCompatibleNullable,
  ForwardCompatibleOptional,
  NonNegativeInt,
  PositiveInt,
  IsoDateTime,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { knownOr } from "./jones/tolerantDecode.ts";

/**
 * Voice review wire compatibility: clients, servers and the broker upgrade independently.
 * Responses drop unknown keys and decode an unknown literal to its field's documented fallback.
 * The server is the downgrade point: it sends only declared keys and literals, never a decode-only
 * fallback, and always sends every field it knows (null for none), so absence means older.
 */

// Frozen for released clients, which reject new values: draft `state`, `reason`, `routing_state`;
// entry `text_state`, `text_origin`; links `status`, `reason`; every `schema` tag. Express new
// meaning as a new field on the draft, entry, list or diagnostics. `state` has no fallback, so
// the server omits an unreadable draft and reports the omission.
export const VoiceReviewState = Schema.Literals([
  "held",
  "paused",
  "editing",
  "blocked",
  "released",
  "deleted",
  "expired",
]);
export type VoiceReviewState = typeof VoiceReviewState.Type;
// Frozen set: an unknown reason decodes to null.
export const VoiceReviewReason = Schema.Literals([
  "source_unavailable",
  "grant_denied",
  "backend_unavailable",
  "capacity",
  "route_required",
  "awaiting_dependency",
  "owner_required",
]);
export const VoiceReviewText = Schema.String.check(
  Schema.isMaxLength(100_000),
  Schema.isPattern(/\S/),
);
const VoiceReviewDraftId = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256));
// The broker supplies structured dependencies. Jones clients have always received draft IDs.
const VoiceReviewDependency = Schema.Union([
  Schema.String,
  Schema.Struct({
    draft_id: VoiceReviewDraftId,
    revision: PositiveInt,
    // Discarded on decode, so a new broker kind must not fail the draft.
    kind: Schema.String,
  }),
]).pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({
      decode: (dependency) => (typeof dependency === "string" ? dependency : dependency.draft_id),
      encode: (id) => id,
    }),
  ),
);
export const VoiceReviewDraft = Schema.Struct({
  id: VoiceReviewDraftId,
  source_id: Schema.String,
  state: VoiceReviewState,
  revision: PositiveInt,
  text: Schema.NullOr(VoiceReviewText),
  transcript_provider: Schema.String,
  language: Schema.NullOr(Schema.String),
  edited: Schema.Boolean,
  created_at: IsoDateTime,
  updated_at: IsoDateTime,
  due_at: Schema.NullOr(IsoDateTime),
  remaining_ms: Schema.NullOr(NonNegativeInt),
  expires_at: IsoDateTime,
  command_id: Schema.NullOr(Schema.String),
  command_status: Schema.NullOr(Schema.String),
  /** An unknown reason decodes to null. */
  reason: ForwardCompatibleNullable(VoiceReviewReason),
  server_now: IsoDateTime,
  /** An unknown routing state decodes as absent. */
  routing_state: ForwardCompatibleOptional(
    Schema.Literals([
      "unclassified",
      "classifying",
      "proposed",
      "owner_required",
      "awaiting_dependency",
      "frozen",
    ]),
  ),
  routing_ref: Schema.optional(Schema.NullOr(Schema.String)),
  routing_target: Schema.optional(Schema.NullOr(Schema.String)),
  dependencies: Schema.optional(Schema.Array(VoiceReviewDependency)),
});
export type VoiceReviewDraft = typeof VoiceReviewDraft.Type;
export const VoiceReviewDraftList = Schema.Struct({
  server_now: IsoDateTime,
  drafts: Schema.Array(VoiceReviewDraft).check(Schema.isMaxLength(200)),
  /** Drafts this server could not read and left out. Absent from older servers. */
  omitted_draft_count: Schema.optionalKey(NonNegativeInt),
});
export type VoiceReviewDraftList = typeof VoiceReviewDraftList.Type;
export const VoiceReviewMutationResult = Schema.Struct({
  draft: VoiceReviewDraft,
  edit_handle: Schema.NullOr(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4096))),
});
export type VoiceReviewMutationResult = typeof VoiceReviewMutationResult.Type;
export const VoiceReviewAction = Schema.Literals([
  "pause",
  "play",
  "edit-begin",
  "edit-save",
  "edit-cancel",
  "send-now",
  "delete",
]);
export type VoiceReviewAction = typeof VoiceReviewAction.Type;
/** Validate the acknowledged transition before adopting its draft or edit lease. */
export function acknowledgesVoiceReviewAction(
  action: VoiceReviewAction,
  expectedRevision: number,
  { draft, edit_handle }: VoiceReviewMutationResult,
): boolean {
  if (draft.revision <= expectedRevision) return false;
  if (action === "edit-begin") return draft.state === "editing" && edit_handle !== null;
  if (edit_handle !== null) return false;
  switch (action) {
    case "pause":
    case "edit-save":
      return draft.state === "paused";
    case "play":
      return draft.state === "held";
    case "edit-cancel":
      return draft.state === "paused" || draft.state === "blocked";
    case "send-now":
      return draft.state === "released" && !!draft.command_id;
    case "delete":
      return draft.state === "deleted";
  }
}

// Requests reject unknown keys, so a new request field needs a server capability the client
// checks first.
const strictPayload = <const Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.Record(Schema.String, Schema.Unknown)
    .check(Schema.isPropertyNames(Schema.Literals(Object.keys(fields))))
    .pipe(Schema.decodeTo(Schema.Struct(fields)));

export const VoiceReviewRevisionPayload = strictPayload({
  expected_revision: PositiveInt,
});
export const VoiceReviewEditSavePayload = strictPayload({
  expected_revision: PositiveInt,
  text: VoiceReviewText,
  edit_handle: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4096)),
});
export const VoiceReviewEditCancelPayload = strictPayload({
  expected_revision: PositiveInt,
  edit_handle: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4096)),
});
export type VoiceReviewMutationPayload =
  | typeof VoiceReviewRevisionPayload.Type
  | typeof VoiceReviewEditSavePayload.Type
  | typeof VoiceReviewEditCancelPayload.Type;

const ReviewedSendWorkstreamId = Schema.String.check(
  Schema.isPattern(/\S/),
  Schema.isMaxLength(256),
);
// Response objects strip unknown keys. Released clients still reject new keys in links, delivery,
// destination, send options and the reviewed-send result, so those objects never grow.
export const VoiceReviewSendOptions = Schema.Struct({
  schema: Schema.Literal("voice.reviewed-send/v1"),
  workstream_ids: Schema.Array(ReviewedSendWorkstreamId),
  can_send_without_workstream: Schema.Boolean,
});
export type VoiceReviewSendOptions = typeof VoiceReviewSendOptions.Type;

export const VoiceReviewSendReviewedPayload = strictPayload({
  expected_revision: PositiveInt,
  workstream_id: Schema.NullOr(ReviewedSendWorkstreamId),
  text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100_000))),
  additional_instructions: Schema.optionalKey(VoiceReviewText),
  edit_handle: Schema.optionalKey(
    Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4096)),
  ),
});
export type VoiceReviewSendReviewedPayload = typeof VoiceReviewSendReviewedPayload.Type;

/** Review time path on the Jones server. GET reads it; PUT changes it for new prompts only. */
export const VOICE_REVIEW_SETTINGS_PATH = "/api/voice-review/settings";
/** Longest review time a person can choose. Zero turns the countdown off. */
export const VOICE_REVIEW_MAX_HOLD_SECONDS = 30;
/** The broker's review time for a source nobody has changed yet. */
export const VOICE_REVIEW_DEFAULT_HOLD_SECONDS = 30;
/**
 * The configured source's review time: the countdown a new prompt shows during review. It never
 * releases the prompt; a source serving it keeps prompts until someone sends them. Zero means no
 * countdown. Older prompts keep their own timer, so a value over 30 (an older hold) still decodes.
 */
export const VoiceReviewHoldSettings = Schema.Struct({
  source_id: Schema.String,
  hold_seconds: NonNegativeInt.check(Schema.isLessThanOrEqualTo(86_400)),
  revision: PositiveInt,
});
export type VoiceReviewHoldSettings = typeof VoiceReviewHoldSettings.Type;
/** The source is the server's configured source, never one a client names. */
export const VoiceReviewHoldSettingsPayload = strictPayload({
  hold_seconds: NonNegativeInt.check(Schema.isLessThanOrEqualTo(VOICE_REVIEW_MAX_HOLD_SECONDS)),
  expected_revision: PositiveInt,
});
export type VoiceReviewHoldSettingsPayload = typeof VoiceReviewHoldSettingsPayload.Type;

export const VoiceReviewSendReviewedResult = Schema.Struct({
  draft: VoiceReviewDraft,
  edit_handle: Schema.Null,
});
export type VoiceReviewSendReviewedResult = typeof VoiceReviewSendReviewedResult.Type;

export class VoiceReviewNotConfiguredError extends Schema.TaggedError<VoiceReviewNotConfiguredError>()(
  "VoiceReviewNotConfiguredError",
  {},
  { httpApiStatus: 503 },
) {
  override get message() {
    return "Voice review is not configured for this environment.";
  }
}
export class VoiceReviewForbiddenError extends Schema.TaggedError<VoiceReviewForbiddenError>()(
  "VoiceReviewForbiddenError",
  {},
  { httpApiStatus: 403 },
) {
  override get message() {
    return "This session cannot access voice review.";
  }
}
export class VoiceReviewNotFoundError extends Schema.TaggedError<VoiceReviewNotFoundError>()(
  "VoiceReviewNotFoundError",
  {},
  { httpApiStatus: 404 },
) {
  override get message() {
    return "The voice draft is unavailable.";
  }
}
export class VoiceReviewConflictError extends Schema.TaggedError<VoiceReviewConflictError>()(
  "VoiceReviewConflictError",
  {},
  { httpApiStatus: 409 },
) {
  override get message() {
    return "The voice draft changed. Refresh it before acting again.";
  }
}
export class VoiceReviewUnavailableError extends Schema.TaggedError<VoiceReviewUnavailableError>()(
  "VoiceReviewUnavailableError",
  {},
  { httpApiStatus: 502 },
) {
  override get message() {
    return "Voice review is unavailable. Refresh the draft to observe its current state.";
  }
}
export const VoiceReviewErrors = [
  VoiceReviewNotConfiguredError,
  VoiceReviewForbiddenError,
  VoiceReviewNotFoundError,
  VoiceReviewConflictError,
  VoiceReviewUnavailableError,
] as const;
export const VoiceReviewError = Schema.Union(VoiceReviewErrors);
export type VoiceReviewError = typeof VoiceReviewError.Type;

const DeliveryId = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(512));
const DirectRouteId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(512),
  Schema.isPattern(/^(?!\.{1,2}$)[^\p{Cc}\p{Cs}]+$/u),
);
const DirectSequence = NonNegativeInt.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));
/**
 * Why a direct Dispatcher delivery did not succeed. Only `dispatch_outcome_unknown` may have
 * delivered the message; the others did not. A receipt with a category this client does not
 * know is dropped when decoded, so it never counts as an acceptance.
 */
const DirectFailureCategory = Schema.Literals([
  "no_dispatcher_reachable",
  "dispatcher_needs_reset",
  "dispatcher_needs_checkout",
  "dispatcher_needs_setup",
  "upload_failed_before_send",
  "dispatch_rejected",
  "dispatch_outcome_unknown",
]);
export const VoiceReviewDirectDeliveryReceipt = Schema.Union([
  Schema.Struct({
    environmentId: DirectRouteId,
    threadId: DirectRouteId,
    commandId: DeliveryId,
    messageId: DeliveryId,
    acceptedSequence: DirectSequence,
    failureCategory: Schema.optionalKey(Schema.Null),
  }),
  Schema.Struct({
    environmentId: Schema.optionalKey(Schema.NullOr(DirectRouteId)),
    threadId: Schema.optionalKey(Schema.NullOr(DirectRouteId)),
    commandId: Schema.optionalKey(Schema.NullOr(DeliveryId)),
    messageId: Schema.optionalKey(Schema.NullOr(DeliveryId)),
    failureCategory: DirectFailureCategory,
  }),
]);
export type VoiceReviewDirectDeliveryReceipt = typeof VoiceReviewDirectDeliveryReceipt.Type;

export const VoiceReviewQueueDelivery = Schema.Struct({
  delivery_id: DeliveryId,
  queue_request_id: DeliveryId,
  payload_sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  destination: Schema.Struct({
    backend: DeliveryId,
    instance: DeliveryId,
    thread_id: Schema.NullOr(DeliveryId),
    project_id: Schema.NullOr(DeliveryId),
  }),
});
export type VoiceReviewQueueDelivery = typeof VoiceReviewQueueDelivery.Type;
export const VoiceReviewQueueDeliveryLinks = Schema.Struct({
  status: Schema.Literals(["ready", "unavailable"]),
  reason: Schema.NullOr(
    Schema.Literals(["forbidden", "source_unavailable", "invalid_receipt", "limit"]),
  ),
  deliveries: Schema.Array(VoiceReviewQueueDelivery).check(Schema.isMaxLength(200)),
  unlinked_delivery_count: Schema.optional(NonNegativeInt.check(Schema.isLessThanOrEqualTo(200))),
}).check(
  Schema.makeFilter((value) =>
    value.status === "ready"
      ? value.reason === null &&
        new Set(value.deliveries.map((delivery) => delivery.delivery_id)).size ===
          value.deliveries.length &&
        value.deliveries.length + (value.unlinked_delivery_count ?? 0) <= 200
      : value.reason !== null &&
        value.deliveries.length === 0 &&
        (value.unlinked_delivery_count === undefined || value.unlinked_delivery_count === 0),
  ),
);
export type VoiceReviewQueueDeliveryLinks = typeof VoiceReviewQueueDeliveryLinks.Type;

/**
 * Whether the server withheld an entry's queue delivery links: "none" (nothing withheld, even
 * when the broker itself sent null links), "no_command" (the draft has no command) or
 * "text_retention" (hidden with the retained text).
 */
export const VoiceReviewQueueDeliveryOmission = Schema.Literals([
  "none",
  "no_command",
  "text_retention",
]);
export type VoiceReviewQueueDeliveryOmission =
  | typeof VoiceReviewQueueDeliveryOmission.Type
  | "unknown";
export const VoiceReviewRecentEntry = Schema.Struct({
  draft: VoiceReviewDraft,
  direct_delivery_receipts: Schema.optionalKey(
    ForwardCompatibleArray(VoiceReviewDirectDeliveryReceipt).check(Schema.isMaxLength(200)),
  ),
  /** Links that cannot be read decode as unavailable with `invalid_receipt`. */
  queue_delivery_links: Schema.optionalKey(
    knownOr(Schema.UndefinedOr(Schema.NullOr(VoiceReviewQueueDeliveryLinks)), {
      status: "unavailable",
      reason: "invalid_receipt",
      deliveries: [],
    }),
  ),
  thread_key: Schema.optional(Schema.NullOr(Schema.String)),
  text: Schema.NullOr(VoiceReviewText),
  /** An unknown text state decodes as "unavailable"; the server then withholds the text. */
  text_state: knownOr(
    Schema.Literals(["available", "deleted", "expired", "unavailable"]),
    "unavailable",
  ),
  /** An unknown origin decodes to null. */
  text_origin: ForwardCompatibleNullable(Schema.Literals(["draft", "retained_command"])),
  original_source_text: Schema.NullOr(VoiceReviewText),
  command_id: Schema.NullOr(Schema.String),
  // Unreadable elements are dropped here only; registry mutation receipts stay strict.
  associations: Schema.optional(ForwardCompatibleArray(ThreadRegistryAssociation)),
  workstream_refs: ForwardCompatibleArray(
    Schema.String.check(Schema.isPattern(/^(native|inferred):.+$/)),
  ),
  /**
   * Why `queue_delivery_links` is null or withheld. Absent from older servers; an unknown value
   * decodes to the decode-only "unknown", which fails to encode, so a server never sends it.
   */
  queue_delivery_omission: Schema.optionalKey(knownOr(VoiceReviewQueueDeliveryOmission, "unknown")),
});
export type VoiceReviewRecentEntry = typeof VoiceReviewRecentEntry.Type;
export const VoiceReviewRecentList = Schema.Struct({
  schema: Schema.Literal("voice.recent-prompts/v1"),
  server_now: IsoDateTime,
  partial: Schema.Boolean,
  unavailable: Schema.Array(Schema.String),
  entries: Schema.Array(VoiceReviewRecentEntry).check(Schema.isMaxLength(200)),
});
export type VoiceReviewRecentList = typeof VoiceReviewRecentList.Type;
/**
 * Routing diagnostics for one draft. Servers project the broker's body before sending it: at most
 * 50 jobs, scalar manifest fields, numeric usage, and no manifest or input digest once the draft's
 * text is past retention. `unavailable` names what was withheld ("jobs", "manifest",
 * "manifest_detail", "usage_detail"); older servers forward the broker's body unprojected.
 */
export const VoiceReviewDiagnostics = Schema.Struct({
  schema: Schema.Literal("voice.routing-diagnostics/v1"),
  draft_id: Schema.String,
  source_id: Schema.String,
  draft_revision: PositiveInt,
  /** The draft revision the server read alongside these diagnostics. Absent from older servers. */
  current_draft_revision: Schema.optionalKey(PositiveInt),
  routing_state: Schema.String,
  jobs: Schema.Array(
    Schema.Struct({
      job_id: Schema.String,
      state: Schema.String,
      input_digest: Schema.String,
      manifest: Schema.Record(Schema.String, Schema.Unknown),
      requested_model: Schema.NullOr(Schema.String),
      observed_model: Schema.NullOr(Schema.String),
      requested_effort: Schema.NullOr(Schema.String),
      observed_effort: Schema.NullOr(Schema.String),
      validation_outcome: Schema.NullOr(Schema.String),
      void_reason: Schema.NullOr(Schema.String),
      usage: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
  unavailable: Schema.Array(Schema.String),
});
export type VoiceReviewDiagnostics = typeof VoiceReviewDiagnostics.Type;
