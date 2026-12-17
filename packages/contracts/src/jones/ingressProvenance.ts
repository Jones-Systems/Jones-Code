import * as Schema from "effect/Schema";

import { IsoDateTime, MessageId, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";

/**
 * Where an instruction entered the system. The channel says how it arrived; the trust tier says how
 * much the server will believe about who sent it. Neither replaces `createdBy` / `creationSource`
 * on orchestration messages: those keep their persisted meaning and this is recorded beside them.
 */
export const IngressChannel = Schema.Literals([
  "voice_wake",
  "voice_ptt",
  "interactive_ui",
  "mobile_ui",
  "queue_cli",
  "mcp_agent",
  "scheduled",
  "unattested",
]);
export type IngressChannel = typeof IngressChannel.Type;

/** Strongest to weakest. Rank comparisons live in `ingressTrustTierRank`. */
export const IngressTrustTier = Schema.Literals([
  "interactive_authenticated",
  "ptt_present",
  "ambient_voice",
  "autonomous",
  "unattested",
]);
export type IngressTrustTier = typeof IngressTrustTier.Type;

export const IngressHostPosture = Schema.Literals(["home", "public"]);
export type IngressHostPosture = typeof IngressHostPosture.Type;

/** A voice excerpt is evidence for a person reading a hold, never a transcript archive. */
export const INGRESS_TRANSCRIPT_EXCERPT_MAX_LENGTH = 280;

export const IngressProvenance = Schema.Struct({
  channel: IngressChannel,
  trustTier: IngressTrustTier,
  /** Shown to the owner, such as "Voice · MacBook", "Manual · MacBook" or "Mobile · iPhone". */
  originLabel: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  captureId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  wakePhrase: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  transcriptExcerpt: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(INGRESS_TRANSCRIPT_EXCERPT_MAX_LENGTH)),
  ),
  capturedAt: Schema.optionalKey(IsoDateTime),
  hostPosture: Schema.optionalKey(IngressHostPosture),
});
export type IngressProvenance = typeof IngressProvenance.Type;

const TRUST_TIER_RANK: Readonly<Record<IngressTrustTier, number>> = {
  interactive_authenticated: 4,
  ptt_present: 3,
  ambient_voice: 2,
  autonomous: 1,
  unattested: 0,
};

/** Higher is more trusted. */
export const ingressTrustTierRank = (tier: IngressTrustTier): number => TRUST_TIER_RANK[tier];

/** The weaker of two tiers. A claim can lower a ceiling but never raise it. */
export const weakerIngressTrustTier = (
  left: IngressTrustTier,
  right: IngressTrustTier,
): IngressTrustTier => (ingressTrustTierRank(left) <= ingressTrustTierRank(right) ? left : right);

/** The tier a channel can earn at best, before the authenticated principal caps it. */
export const ingressTrustTierForChannel = (channel: IngressChannel): IngressTrustTier => {
  switch (channel) {
    case "interactive_ui":
    case "mobile_ui":
      return "interactive_authenticated";
    case "voice_ptt":
      return "ptt_present";
    case "voice_wake":
      return "ambient_voice";
    case "mcp_agent":
    case "scheduled":
      return "autonomous";
    case "queue_cli":
    case "unattested":
      return "unattested";
  }
};

/**
 * Everything short of an authenticated typed or tapped instruction is tainted: a run that carries
 * it may not be used to approve its own destructive follow-ups, however it later reaches other runs.
 */
export const isTaintedIngressTrustTier = (tier: IngressTrustTier): boolean =>
  tier !== "interactive_authenticated";

export const isVoiceIngressChannel = (channel: IngressChannel): boolean =>
  channel === "voice_wake" || channel === "voice_ptt";

/** What a queue dispatch records when its sender gives no provenance at all. */
export const UNATTESTED_INGRESS_PROVENANCE: IngressProvenance = {
  channel: "unattested",
  trustTier: "unattested",
  originLabel: "Unattested",
};

/** Public display projection of a message's recorded ingress provenance (omits voice transcripts). */
export const MessageOrigin = Schema.Struct({
  messageId: MessageId,
  channel: IngressChannel,
  originLabel: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
});
export type MessageOrigin = typeof MessageOrigin.Type;

export const MessageOriginsListInput = Schema.Struct({
  threadId: ThreadId,
});
export type MessageOriginsListInput = typeof MessageOriginsListInput.Type;

export const MessageOriginsListResult = Schema.Struct({
  threadId: ThreadId,
  origins: Schema.Array(MessageOrigin),
});
export type MessageOriginsListResult = typeof MessageOriginsListResult.Type;

export const MessageOriginsEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    threadId: ThreadId,
    origins: Schema.Array(MessageOrigin),
  }),
  Schema.Struct({
    type: Schema.Literal("upsert"),
    threadId: ThreadId,
    origin: MessageOrigin,
  }),
]);
export type MessageOriginsEvent = typeof MessageOriginsEvent.Type;

export class MessageOriginsError extends Schema.TaggedError<MessageOriginsError>()(
  "MessageOriginsError",
  {
    code: Schema.Literals(["storage_unavailable"]),
  },
) {
  override get message() {
    return "Message origins are unavailable.";
  }
}
