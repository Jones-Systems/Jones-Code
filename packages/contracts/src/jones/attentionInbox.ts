import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "../baseSchemas.ts";
import { ProviderRequestKind } from "../providerPolicy.ts";
import { DestructiveGuardHold, DestructiveGuardHoldStatus } from "./destructiveGuardHold.ts";

/**
 * Everything on this environment that waits for the owner, as the server sees it. The server owns
 * the list and its order: a client renders it and notifies from it, and does not rebuild it from
 * thread shells. An item is keyed by `(environmentId, kind, itemId)`.
 */
export const AttentionInboxItemKind = Schema.Literals([
  "user_input",
  "tool_approval",
  "guard_hold",
  "secret_request",
  "start_failure",
]);
export type AttentionInboxItemKind = typeof AttentionInboxItemKind.Type;

/**
 * Names the kinds a client can show beyond the first four. A client released before a kind existed
 * cannot decode it, so the server sends one of these only to a client that lists it. A name this
 * server does not know is ignored.
 */
export const AttentionInboxInput = Schema.Struct({
  accepts: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type AttentionInboxInput = typeof AttentionInboxInput.Type;

/**
 * The longest `itemId` a client accepts. `itemId` only keys an item in the list: a client answers
 * by `requestId`, `turnItemId` or the hold's `holdId`, which carry the full identifiers.
 */
export const ATTENTION_INBOX_ITEM_ID_MAX_LENGTH = 256;
const itemIdentifier = TrimmedNonEmptyString.check(
  Schema.isMaxLength(ATTENTION_INBOX_ITEM_ID_MAX_LENGTH),
);
const threadFields = {
  environmentId: EnvironmentId,
  itemId: itemIdentifier,
  threadId: ThreadId,
  threadTitle: Schema.String,
  projectId: ProjectId,
  createdAt: IsoDateTime,
} as const;

export const AttentionInboxUserInputItem = Schema.Struct({
  ...threadFields,
  kind: Schema.Literal("user_input"),
  requestId: RuntimeRequestId,
  questionCount: NonNegativeInt,
  contextExcerpt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(400))),
});
export type AttentionInboxUserInputItem = typeof AttentionInboxUserInputItem.Type;

export const AttentionInboxToolApprovalItem = Schema.Struct({
  ...threadFields,
  kind: Schema.Literal("tool_approval"),
  requestId: RuntimeRequestId,
  requestKind: ProviderRequestKind,
  summary: Schema.String.check(Schema.isMaxLength(400)),
  /** The run that asked came from voice or another source short of an authenticated typed input. */
  voiceTainted: Schema.optionalKey(Schema.Boolean),
});
export type AttentionInboxToolApprovalItem = typeof AttentionInboxToolApprovalItem.Type;

export const AttentionInboxGuardHoldItem = Schema.Struct({
  ...threadFields,
  kind: Schema.Literal("guard_hold"),
  hold: DestructiveGuardHold,
});
export type AttentionInboxGuardHoldItem = typeof AttentionInboxGuardHoldItem.Type;

/**
 * A request for a secret value. It never shares a kind with `user_input`: a client must not offer a
 * secret field in a question card, and no secret value passes through the inbox.
 */
export const AttentionInboxSecretRequestItem = Schema.Struct({
  ...threadFields,
  kind: Schema.Literal("secret_request"),
  turnItemId: TurnItemId,
  label: Schema.String.check(Schema.isMaxLength(240)),
});
export type AttentionInboxSecretRequestItem = typeof AttentionInboxSecretRequestItem.Type;

/**
 * The owner answered, the answer is saved, and the run that should deliver it failed before the
 * agent began. It leaves the list when a later run in the thread begins or the thread is settled.
 */
export const AttentionInboxStartFailureItem = Schema.Struct({
  ...threadFields,
  kind: Schema.Literal("start_failure"),
  runId: RunId,
  /**
   * `not_sent`: the answer never went to the agent. `unconfirmed`: it was being handed over and
   * nothing shows the agent took it, so sending it again could deliver it twice.
   */
  delivery: Schema.Literals(["not_sent", "unconfirmed"]),
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(400))),
});
export type AttentionInboxStartFailureItem = typeof AttentionInboxStartFailureItem.Type;

export const AttentionInboxItem = Schema.Union([
  AttentionInboxUserInputItem,
  AttentionInboxToolApprovalItem,
  AttentionInboxGuardHoldItem,
  AttentionInboxSecretRequestItem,
  AttentionInboxStartFailureItem,
]);
export type AttentionInboxItem = typeof AttentionInboxItem.Type;

export const AttentionInboxItemKey = Schema.Struct({
  environmentId: EnvironmentId,
  kind: AttentionInboxItemKind,
  itemId: itemIdentifier,
});
export type AttentionInboxItemKey = typeof AttentionInboxItemKey.Type;

export const attentionInboxItemKey = (item: {
  readonly environmentId: string;
  readonly kind: AttentionInboxItemKind;
  readonly itemId: string;
}): string => `${item.environmentId}\u0000${item.kind}\u0000${item.itemId}`;

export const AttentionInboxSnapshot = Schema.Struct({
  environmentId: EnvironmentId,
  /** Rises with every change this server makes to the list. Compare it; do not interpret it. */
  revision: NonNegativeInt,
  generatedAt: IsoDateTime,
  /** Ordered by the server: guard holds first, then the oldest request first. */
  items: Schema.Array(AttentionInboxItem),
});
export type AttentionInboxSnapshot = typeof AttentionInboxSnapshot.Type;

/** A subscription starts with a snapshot, then sends only what changed. */
export const AttentionInboxEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("snapshot"), snapshot: AttentionInboxSnapshot }),
  Schema.Struct({
    type: Schema.Literal("upsert"),
    revision: NonNegativeInt,
    item: AttentionInboxItem,
  }),
  Schema.Struct({
    type: Schema.Literal("remove"),
    revision: NonNegativeInt,
    key: AttentionInboxItemKey,
  }),
]);
export type AttentionInboxEvent = typeof AttentionInboxEvent.Type;

export const GuardHoldListInput = Schema.Struct({
  /** Defaults to pending holds only. */
  statuses: Schema.optionalKey(Schema.Array(DestructiveGuardHoldStatus)),
  threadId: Schema.optionalKey(ThreadId),
});
export type GuardHoldListInput = typeof GuardHoldListInput.Type;

export const GuardHoldListResult = Schema.Struct({
  environmentId: EnvironmentId,
  holds: Schema.Array(DestructiveGuardHold),
});
export type GuardHoldListResult = typeof GuardHoldListResult.Type;

export class AttentionInboxError extends Schema.TaggedError<AttentionInboxError>()(
  "AttentionInboxError",
  { code: Schema.Literals(["storage_unavailable"]) },
) {
  override get message() {
    return "The attention inbox is unavailable. Try again.";
  }
}
