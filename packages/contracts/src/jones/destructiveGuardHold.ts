import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { ChatAttachment } from "../chatAttachment.ts";
import { IngressChannel, INGRESS_TRANSCRIPT_EXCERPT_MAX_LENGTH } from "./ingressProvenance.ts";

/**
 * A batched, per-thread approval for destructive work. An agent proposes the items; only an
 * interactive owner session resolves them. The server computes each effect digest, so an approval
 * names exactly the effect it was shown and nothing an agent re-describes later.
 */
const DESTRUCTIVE_GUARD_MAX_ITEMS = 100;
const DESTRUCTIVE_GUARD_MAX_MEMBERS = 500;
export const DESTRUCTIVE_GUARD_MAX_TTL_SECONDS = 24 * 60 * 60;
export const DESTRUCTIVE_GUARD_DEFAULT_TTL_SECONDS = 60 * 60;
const DESTRUCTIVE_GUARD_MAX_ATTACHMENTS = 8;

export const DestructiveGuardHoldId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("DestructiveGuardHoldId"),
);
export type DestructiveGuardHoldId = typeof DestructiveGuardHoldId.Type;

/** Lowercase SHA-256 hex over the canonical effect, computed by the server. */
export const DestructiveGuardEffectDigest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
export type DestructiveGuardEffectDigest = typeof DestructiveGuardEffectDigest.Type;

export const DestructiveGuardHoldStatus = Schema.Literals([
  "pending",
  "resolved",
  "expired",
  "cancelled",
]);
export type DestructiveGuardHoldStatus = typeof DestructiveGuardHoldStatus.Type;

export const DestructiveGuardReversibility = Schema.Literals(["recoverable", "irreversible"]);
export type DestructiveGuardReversibility = typeof DestructiveGuardReversibility.Type;

const itemIdentifier = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const text = (max: number) => TrimmedNonEmptyString.check(Schema.isMaxLength(max));

/** One removable thing inside a naturally grouped, same-risk item, such as a single worktree. */
export const DestructiveGuardHoldMember = Schema.Struct({
  memberId: itemIdentifier,
  effectDigest: DestructiveGuardEffectDigest,
  label: text(240),
  meta: Schema.optionalKey(text(240)),
  expectedRemovedBytes: Schema.optionalKey(NonNegativeInt),
  defaultSelected: Schema.optionalKey(Schema.Boolean),
});
export type DestructiveGuardHoldMember = typeof DestructiveGuardHoldMember.Type;

export const DestructiveGuardHoldItem = Schema.Struct({
  itemId: itemIdentifier,
  effectDigest: DestructiveGuardEffectDigest,
  title: text(160),
  /** One sentence, so a person can decide without opening anything. */
  shortExplanation: text(240),
  expandedExplanation: Schema.optionalKey(text(2000)),
  bullets: Schema.optionalKey(Schema.Array(text(300)).check(Schema.isMaxLength(12))),
  reversibility: DestructiveGuardReversibility,
  /** A short flag that sets an item apart from its group, such as "Unpushed". */
  riskLabel: Schema.optionalKey(text(60)),
  expectedRemovedBytes: Schema.optionalKey(NonNegativeInt),
  /** Display text such as "~1.78 GB" or "12 files". */
  expectedRemovedSummary: Schema.optionalKey(text(80)),
  members: Schema.optionalKey(
    Schema.Array(DestructiveGuardHoldMember).check(
      Schema.isMaxLength(DESTRUCTIVE_GUARD_MAX_MEMBERS),
    ),
  ),
});
export type DestructiveGuardHoldItem = typeof DestructiveGuardHoldItem.Type;

/** What the owner is told about where the request came from. It carries no verification claim. */
export const DestructiveGuardHoldOrigin = Schema.Struct({
  channel: IngressChannel,
  originLabel: text(120),
  isVoice: Schema.Boolean,
});
export type DestructiveGuardHoldOrigin = typeof DestructiveGuardHoldOrigin.Type;

export const DestructiveGuardHoldDecision = Schema.Struct({
  approvedItemIds: Schema.Array(itemIdentifier),
  /** Present for items that list members: the ones approved. */
  approvedMemberIdsByItem: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Array(itemIdentifier)),
  ),
  skippedItemIds: Schema.Array(itemIdentifier),
  note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4000))),
  resolvedAt: IsoDateTime,
});
export type DestructiveGuardHoldDecision = typeof DestructiveGuardHoldDecision.Type;

export const DestructiveGuardHold = Schema.Struct({
  holdId: DestructiveGuardHoldId,
  /** Starts at 1 and rises on every change, so a stale answer cannot resolve a changed hold. */
  revision: PositiveInt,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  status: DestructiveGuardHoldStatus,
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
  origin: DestructiveGuardHoldOrigin,
  /** Set only for a short matched voice excerpt, never a long transcript. */
  transcriptExcerpt: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(INGRESS_TRANSCRIPT_EXCERPT_MAX_LENGTH)),
  ),
  items: Schema.Array(DestructiveGuardHoldItem).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(DESTRUCTIVE_GUARD_MAX_ITEMS),
  ),
  /** Present once the hold is no longer pending and an answer was recorded. */
  decision: Schema.optionalKey(DestructiveGuardHoldDecision),
});
export type DestructiveGuardHold = typeof DestructiveGuardHold.Type;

/** The owner's answer. Every item is either approved or skipped; nothing is left implicit. */
export const DestructiveGuardHoldResolution = Schema.Struct({
  holdId: DestructiveGuardHoldId,
  revision: PositiveInt,
  approvedItemIds: Schema.Array(itemIdentifier),
  approvedMemberIdsByItem: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Array(itemIdentifier)),
  ),
  skippedItemIds: Schema.Array(itemIdentifier),
  note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4000))),
  /** Files that go to the thread with the answer. */
  attachments: Schema.optionalKey(
    Schema.Array(ChatAttachment).check(Schema.isMaxLength(DESTRUCTIVE_GUARD_MAX_ATTACHMENTS)),
  ),
});
export type DestructiveGuardHoldResolution = typeof DestructiveGuardHoldResolution.Type;

const proposedEffect = Schema.Record(Schema.String, Schema.Json);

export const DestructiveGuardProposedMember = Schema.Struct({
  memberId: itemIdentifier,
  /** What exactly will be removed. The server hashes it; the digest comes back in the result. */
  effect: proposedEffect,
  label: text(240),
  meta: Schema.optionalKey(text(240)),
  expectedRemovedBytes: Schema.optionalKey(NonNegativeInt),
  defaultSelected: Schema.optionalKey(Schema.Boolean),
});
export type DestructiveGuardProposedMember = typeof DestructiveGuardProposedMember.Type;

export const DestructiveGuardProposedItem = Schema.Struct({
  itemId: itemIdentifier,
  effect: proposedEffect,
  title: text(160),
  shortExplanation: text(240),
  expandedExplanation: Schema.optionalKey(text(2000)),
  bullets: Schema.optionalKey(Schema.Array(text(300)).check(Schema.isMaxLength(12))),
  reversibility: DestructiveGuardReversibility,
  riskLabel: Schema.optionalKey(text(60)),
  expectedRemovedBytes: Schema.optionalKey(NonNegativeInt),
  expectedRemovedSummary: Schema.optionalKey(text(80)),
  members: Schema.optionalKey(
    Schema.Array(DestructiveGuardProposedMember).check(
      Schema.isMaxLength(DESTRUCTIVE_GUARD_MAX_MEMBERS),
    ),
  ),
});
export type DestructiveGuardProposedItem = typeof DestructiveGuardProposedItem.Type;

/** What an agent submits. The hold's thread is the calling thread; origin comes from its run. */
export const DestructiveGuardProposal = Schema.Struct({
  /** Repeat the same ID and items to read a hold back after a lost reply instead of making another. */
  clientRequestId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  ttlSeconds: Schema.optionalKey(
    PositiveInt.check(Schema.isLessThanOrEqualTo(DESTRUCTIVE_GUARD_MAX_TTL_SECONDS)),
  ),
  items: Schema.Array(DestructiveGuardProposedItem).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(DESTRUCTIVE_GUARD_MAX_ITEMS),
  ),
});
export type DestructiveGuardProposal = typeof DestructiveGuardProposal.Type;

/** The digests the agent keeps to prove, when it later acts, that it acts on what was approved. */
export const DestructiveGuardProposalReceipt = Schema.Struct({
  holdId: DestructiveGuardHoldId,
  revision: PositiveInt,
  status: DestructiveGuardHoldStatus,
  expiresAt: IsoDateTime,
  items: Schema.Array(
    Schema.Struct({
      itemId: itemIdentifier,
      effectDigest: DestructiveGuardEffectDigest,
      members: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({ memberId: itemIdentifier, effectDigest: DestructiveGuardEffectDigest }),
        ),
      ),
    }),
  ),
});
export type DestructiveGuardProposalReceipt = typeof DestructiveGuardProposalReceipt.Type;

export const GuardApprovalListInput = Schema.Struct({
  statuses: Schema.optionalKey(Schema.Array(DestructiveGuardHoldStatus)),
});

export const GuardApprovalListResult = Schema.Struct({
  holds: Schema.Array(
    Schema.Struct({
      holdId: DestructiveGuardHoldId,
      revision: PositiveInt,
      status: DestructiveGuardHoldStatus,
      clientRequestId: DestructiveGuardProposal.fields.clientRequestId,
      createdAt: IsoDateTime,
      expiresAt: IsoDateTime,
      items: DestructiveGuardHold.fields.items,
      decision: DestructiveGuardHold.fields.decision,
    }),
  ),
});

export const GuardApprovalCancelInput = Schema.Struct({ holdId: DestructiveGuardHoldId });
export const GuardApprovalCancelResult = Schema.Struct({
  holdId: DestructiveGuardHoldId,
  revision: PositiveInt,
  status: Schema.Literal("cancelled"),
});

export class DestructiveGuardHoldError extends Schema.TaggedError<DestructiveGuardHoldError>()(
  "DestructiveGuardHoldError",
  {
    code: Schema.Literals([
      "hold_not_found",
      "hold_not_pending",
      "stale_revision",
      "invalid_resolution",
      "invalid_proposal",
      "resolver_not_permitted",
      "request_conflict",
      "storage_unavailable",
    ]),
    /** For `hold_not_pending`: how the hold ended. */
    status: Schema.optionalKey(DestructiveGuardHoldStatus),
    detail: Schema.optionalKey(Schema.String),
  },
) {
  override get message() {
    switch (this.code) {
      case "hold_not_found":
        return "That approval request no longer exists.";
      case "hold_not_pending":
        return `This approval request already ended${this.status === undefined ? "" : ` (${this.status})`}. It cannot be answered again.`;
      case "stale_revision":
        return "This approval request changed. Open the current one before answering.";
      case "invalid_resolution":
        return this.detail ?? "The answer does not match the items in this approval request.";
      case "invalid_proposal":
        return this.detail ?? "The approval request is not valid.";
      case "resolver_not_permitted":
        return "Only an interactive, signed-in owner session can answer an approval request.";
      case "request_conflict":
        return "This request ID was already used with different items.";
      case "storage_unavailable":
        return "Approval requests are unavailable. Try again.";
    }
  }
}
