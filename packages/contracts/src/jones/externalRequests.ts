import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";

const text = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const identifier = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const label = TrimmedNonEmptyString.check(Schema.isMaxLength(100));
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));

export const ExternalRequestOrigin = text(2048).check(
  Schema.makeFilter((value) => {
    try {
      const url = new URL(value);
      return (url.protocol === "https:" || url.protocol === "http:") && value === url.origin;
    } catch {
      return false;
    }
  }),
);

export const JonesFeedbackPayloadV1 = Schema.Struct({
  schema: Schema.Literal("jones-feedback/1"),
  submissionId: identifier,
  projectKey: Schema.optionalKey(identifier),
  receivedAt: IsoDateTime.check(
    Schema.makeFilter(
      (value) =>
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/u.test(value) &&
        Number.isFinite(Date.parse(value)),
    ),
  ),
  linkLabel: label,
  origin: ExternalRequestOrigin,
  category: text(100),
  note: text(32_768),
  reporterName: text(240),
  pagePath: text(2048),
  pageTitle: text(512),
  target: Schema.Json,
  context: Schema.Json,
  client: Schema.Json,
});
export type JonesFeedbackPayloadV1 = typeof JonesFeedbackPayloadV1.Type;

export const ExternalRequestRisk = Schema.Literals(["standard", "destructive"]);
export type ExternalRequestRisk = typeof ExternalRequestRisk.Type;
export const ExternalRequestRiskSignal = Schema.Struct({
  kind: Schema.Literals([
    "destructive_verb",
    "command_like",
    "credential_request",
    "instruction_override",
  ]),
  match: Schema.String,
  /** UTF-16 offsets, end exclusive, into the note unless field is "category". */
  start: NonNegativeInt,
  end: NonNegativeInt,
  field: Schema.optionalKey(Schema.Literal("category")),
});
export type ExternalRequestRiskSignal = typeof ExternalRequestRiskSignal.Type;

export const ExternalRequestRoute = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("dispatcher") }),
  Schema.Struct({
    kind: Schema.Literal("thread"),
    threadId: ThreadId,
    threadCreatedAt: Schema.optionalKey(IsoDateTime),
  }),
  Schema.Struct({ kind: Schema.Literal("unrouted") }),
]);
export type ExternalRequestRoute = typeof ExternalRequestRoute.Type;

export const ExternalRequestStatus = Schema.Literals(["pending", "approved", "denied", "expired"]);
export type ExternalRequestStatus = typeof ExternalRequestStatus.Type;
export const ExternalRequestDispatchState = Schema.Literals([
  "none",
  "pending",
  "dispatched",
  "failed",
]);
export type ExternalRequestDispatchState = typeof ExternalRequestDispatchState.Type;

export const ExternalRequestTarget = Schema.Struct({
  threadId: ThreadId,
  threadCreatedAt: IsoDateTime,
  dispatcherSlotRevision: Schema.optionalKey(NonNegativeInt),
});
export type ExternalRequestTarget = typeof ExternalRequestTarget.Type;

const summaryFields = {
  requestId: identifier,
  linkId: identifier,
  linkLabel: label,
  category: text(100),
  noteExcerpt: text(400),
  risk: ExternalRequestRisk,
  proposedRoute: ExternalRequestRoute,
  status: ExternalRequestStatus,
  revision: NonNegativeInt,
  dispatchState: ExternalRequestDispatchState,
  receivedAt: IsoDateTime,
  expiresAt: IsoDateTime,
  updatedAt: IsoDateTime,
} as const;

export const ExternalRequestSummary = Schema.Struct(summaryFields);
export type ExternalRequestSummary = typeof ExternalRequestSummary.Type;

const decisionFields = {
  decision: Schema.Literals(["approve", "deny"]),
  ownerNote: Schema.optionalKey(text(4000)),
} as const;
export const ExternalRequestDecision = Schema.Struct({
  ...decisionFields,
  decidedAt: IsoDateTime,
  target: Schema.optionalKey(ExternalRequestTarget),
});
export type ExternalRequestDecision = typeof ExternalRequestDecision.Type;

export const ExternalRequest = Schema.Struct({
  ...summaryFields,
  payload: JonesFeedbackPayloadV1,
  canonicalContentDigest: digest,
  classifierVersion: TrimmedNonEmptyString,
  riskSignals: Schema.Array(ExternalRequestRiskSignal),
  liveTarget: Schema.NullOr(ExternalRequestTarget),
  bindingDigest: digest,
  decision: Schema.NullOr(ExternalRequestDecision),
  dispatchThreadId: Schema.NullOr(ThreadId),
  dispatchCommandId: Schema.NullOr(identifier),
  dispatchMessageId: Schema.NullOr(identifier),
});
export type ExternalRequest = typeof ExternalRequest.Type;

const linkFields = {
  label,
  projectKey: Schema.optionalKey(identifier),
  route: ExternalRequestRoute,
  allowedOrigins: Schema.Array(ExternalRequestOrigin).check(Schema.isMaxLength(32)),
} as const;

export const ExternalRequestLinkCreate = Schema.Struct(linkFields);
export type ExternalRequestLinkCreate = typeof ExternalRequestLinkCreate.Type;
const linkSummaryFields = {
  ...linkFields,
  linkId: identifier,
  enabled: Schema.Boolean,
  createdAt: IsoDateTime,
  revokedAt: Schema.NullOr(IsoDateTime),
} as const;
export const ExternalRequestLinkSummary = Schema.Struct(linkSummaryFields);
export type ExternalRequestLinkSummary = typeof ExternalRequestLinkSummary.Type;
export const ExternalRequestLinkCreated = Schema.Struct({
  ...linkSummaryFields,
  webhookUrl: TrimmedNonEmptyString,
  signingSecret: TrimmedNonEmptyString,
});
export type ExternalRequestLinkCreated = typeof ExternalRequestLinkCreated.Type;

export const ExternalRequestIdInput = Schema.Struct({ requestId: identifier });
export const ExternalRequestLinkIdInput = Schema.Struct({ linkId: identifier });
export const ExternalRequestListInput = Schema.Struct({
  statuses: Schema.optionalKey(Schema.Array(ExternalRequestStatus)),
  /** Exclusive cursor from the preceding page. */
  before: Schema.optionalKey(Schema.Struct({ receivedAt: IsoDateTime, requestId: identifier })),
});
export type ExternalRequestListInput = typeof ExternalRequestListInput.Type;

const revisionFields = { requestId: identifier, revision: NonNegativeInt } as const;
export const ExternalRequestSetRouteInput = Schema.Struct({
  ...revisionFields,
  route: ExternalRequestRoute,
});
export type ExternalRequestSetRouteInput = typeof ExternalRequestSetRouteInput.Type;
const bindingFields = { ...revisionFields, bindingDigest: digest } as const;
export const ExternalRequestArmInput = Schema.Struct(bindingFields);
export type ExternalRequestArmInput = typeof ExternalRequestArmInput.Type;
export const ExternalRequestArm = Schema.Struct({
  armToken: identifier,
  notBefore: IsoDateTime,
  expiresAt: IsoDateTime,
});
export type ExternalRequestArm = typeof ExternalRequestArm.Type;
export const ExternalRequestDecideInput = Schema.Struct({
  ...bindingFields,
  ...decisionFields,
  armToken: Schema.optionalKey(identifier),
});
export type ExternalRequestDecideInput = typeof ExternalRequestDecideInput.Type;

export class ExternalRequestError extends Schema.TaggedError<ExternalRequestError>()(
  "ExternalRequestError",
  {
    code: Schema.Literals([
      "storage_unavailable",
      "resolver_not_permitted",
      "not_found",
      "stale_revision",
      "binding_changed",
      "target_unavailable",
      "confirmation_required",
      "confirmation_expired",
    ]),
  },
) {}
