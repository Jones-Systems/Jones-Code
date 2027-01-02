import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { ModelSelection } from "../modelSelection.ts";
import { ProviderInstanceId } from "../providerInstance.ts";

export const DISPATCHER_SLOT_VERSION = "jones.dispatcher-slot/v1";
export const DISPATCHER_FAILOVER_SYNC_VERSION = "jones.dispatcher-failover-sync/v1";

export const DispatcherDestinationUnreachable = Schema.Literal("destination_unreachable");

export const DispatcherFailoverOrder = Schema.Struct({
  environmentIds: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(256))).check(
    Schema.isMaxLength(256),
    Schema.makeFilter((ids) => new Set(ids).size === ids.length),
  ),
  revision: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
  ),
  updatedAt: IsoDateTime.check(
    Schema.isMaxLength(40),
    Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/),
    Schema.makeFilter((value) => Number.isFinite(Date.parse(value))),
  ),
});
export type DispatcherFailoverOrder = typeof DispatcherFailoverOrder.Type;

export const DispatcherDegradation = Schema.Struct({
  slot: Schema.Literal("primary"),
  slotRevision: NonNegativeInt,
  threadId: ThreadId,
  observedAt: IsoDateTime,
  issue: Schema.Union([
    Schema.Struct({
      status: Schema.Literal("needs_reset"),
      reason: Schema.Literal("thread_unavailable"),
    }),
    Schema.Struct({
      status: Schema.Literal("needs_checkout"),
      reason: Schema.Literal("checkout_unavailable"),
    }),
  ]),
  /**
   * The failed run behind this alert. `issue` is a closed union that older relays decode, so a run
   * failure keeps the `thread_unavailable` issue and older relays drop this key. `state` is
   * `waiting` or `stopped` for a Dispatcher that cannot take work, and `held` for a request that
   * its replacement did not receive. Treat any other value as `waiting`.
   */
  failedRun: Schema.optionalKey(Schema.Struct({ runId: RunId, state: Schema.String })),
});
export type DispatcherDegradation = typeof DispatcherDegradation.Type;

// A legacy relay reads the event as a tombstone for this reserved activity key.
export const DISPATCHER_AWARENESS_THREAD_KEY = ThreadId.make(
  "jones:dispatcher:slot:primary:awareness",
);

export const DispatcherSlotId = Schema.Literal("primary");
export type DispatcherSlotId = typeof DispatcherSlotId.Type;

export const DispatcherStatus = Schema.Literals(["ready", "routing", "needs_reset", "unbound"]);
export type DispatcherStatus = typeof DispatcherStatus.Type;

export const DispatcherServiceTier = Schema.Literals(["ultrafast", "priority", "default"]);

export const DispatcherModelSummary = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  effort: Schema.NullOr(Schema.String),
  serviceTier: Schema.NullOr(DispatcherServiceTier),
  fastMode: Schema.Boolean,
});
export type DispatcherModelSummary = typeof DispatcherModelSummary.Type;

export const DispatcherHeldRequest = Schema.Struct({
  threadId: ThreadId,
  runId: RunId,
  failedAt: IsoDateTime,
  /**
   * `may_have_acted`, `expired`, `unsupported` or `delivery_failed`. Open to later values, which
   * clients show without an explanation.
   */
  reason: Schema.String,
});
export type DispatcherHeldRequest = typeof DispatcherHeldRequest.Type;

/** Lets a client that sent the original message follow it to the replacement. */
export const DispatcherRecoveredRequest = Schema.Struct({
  fromThreadId: ThreadId,
  fromMessageId: MessageId,
  threadId: ThreadId,
  messageId: MessageId,
});
export type DispatcherRecoveredRequest = typeof DispatcherRecoveredRequest.Type;

/** What one run read and routed. A null is unknown, never zero. */
export const DispatcherRunUsage = Schema.Struct({
  startingContextTokens: Schema.NullOr(Schema.Number),
  endingContextTokens: Schema.NullOr(Schema.Number),
  discoveryCalls: Schema.Number,
  discoveryResultBytes: Schema.NullOr(Schema.Number),
  discoveryByTool: Schema.Record(
    Schema.String,
    Schema.Struct({ calls: Schema.Number, resultBytes: Schema.NullOr(Schema.Number) }),
  ),
  sendCalls: Schema.Number,
  launchCalls: Schema.Number,
  timeToFirstSendMs: Schema.NullOr(Schema.Number),
  timeToFirstLaunchMs: Schema.NullOr(Schema.Number),
});
export type DispatcherRunUsage = typeof DispatcherRunUsage.Type;

/** The saved record of one finished Dispatcher run. It never holds message text. */
export const DispatcherRunRecord = Schema.Struct({
  runId: RunId,
  threadId: ThreadId,
  completedAt: IsoDateTime,
  runClass: Schema.String,
  outcome: Schema.String,
  /** How the request arrived, or null when that was not recorded. */
  ingressChannel: Schema.NullOr(Schema.String),
  providerInstanceId: ProviderInstanceId,
  requestedModel: Schema.String,
  /** The model the provider reported, or null when it reported none. */
  observedModel: Schema.NullOr(Schema.String),
  /** The thread had already been replaced when this run was requested. */
  onRetiredThread: Schema.Boolean,
  /** False when the server did not watch the whole run, so its counts may be too low. */
  completeObservation: Schema.Boolean,
  usage: Schema.NullOr(DispatcherRunUsage),
  durationMs: Schema.NullOr(Schema.Number),
});
export type DispatcherRunRecord = typeof DispatcherRunRecord.Type;

/** One retired backing thread that previously held the Dispatcher slot. */
export const DispatcherHistoryEntry = Schema.Struct({
  threadId: ThreadId,
  threadCreatedAt: IsoDateTime,
  title: Schema.optionalKey(Schema.String),
  retiredAt: Schema.optionalKey(IsoDateTime),
});
export type DispatcherHistoryEntry = typeof DispatcherHistoryEntry.Type;

export const DispatcherSlotState = Schema.Struct({
  slot: DispatcherSlotId,
  revision: NonNegativeInt,
  binding: Schema.NullOr(
    Schema.Struct({
      threadId: ThreadId,
      threadCreatedAt: IsoDateTime,
      projectId: ProjectId,
      updatedAt: IsoDateTime,
      threadTitle: Schema.optionalKey(Schema.String),
    }),
  ),
  previousThreadId: Schema.NullOr(ThreadId),
  status: DispatcherStatus,
  issueReason: Schema.optionalKey(
    Schema.Literals(["thread_unavailable", "checkout_unavailable", "run_failed"]),
  ),
  modelSummary: Schema.NullOr(DispatcherModelSummary),
  /**
   * How a failed Dispatcher is being replaced: `recovering` ends within moments, `waiting` needs
   * time or a usable account, and `stopped` needs the owner. Open to later values.
   */
  recovery: Schema.optionalKey(Schema.Struct({ runId: RunId, state: Schema.String })),
  /** Failed requests on replaced Dispatchers that were not sent again, newest first. */
  heldRequests: Schema.optionalKey(Schema.Array(DispatcherHeldRequest)),
  /** Failed requests that a replacement received, newest first. */
  recoveredRequests: Schema.optionalKey(Schema.Array(DispatcherRecoveredRequest)),
  /** Retired backing threads for this slot, newest first (excluding the currently bound thread). */
  history: Schema.optionalKey(Schema.Array(DispatcherHistoryEntry)),
});
export type DispatcherSlotState = typeof DispatcherSlotState.Type;

const mutationFields = {
  expectedRevision: Schema.optionalKey(NonNegativeInt),
  clientRequestId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
};
export const DispatcherBindInput = Schema.Struct({ threadId: ThreadId, ...mutationFields });
export type DispatcherBindInput = typeof DispatcherBindInput.Type;
export const DispatcherRotateInput = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
  modelSelection: Schema.optionalKey(ModelSelection),
  ...mutationFields,
});
export type DispatcherRotateInput = typeof DispatcherRotateInput.Type;

export class DispatcherSlotError extends Schema.TaggedError<DispatcherSlotError>()(
  "DispatcherSlotError",
  {
    code: Schema.Literals([
      "thread_ineligible",
      "project_unavailable",
      "model_unavailable",
      "revision_conflict",
      "request_conflict",
      "storage_unavailable",
    ]),
  },
) {
  override get message() {
    switch (this.code) {
      case "thread_ineligible":
        return "Choose an existing, unarchived dispatcher thread.";
      case "project_unavailable":
        return "The dispatcher project is unavailable.";
      case "model_unavailable":
        return "Choose an available dispatcher model.";
      case "revision_conflict":
        return "The dispatcher changed. Read the current slot before trying again.";
      case "request_conflict":
        return "This dispatcher request ID was already used with different inputs.";
      case "storage_unavailable":
        return "Dispatcher state is unavailable. Retry with the same request ID.";
    }
  }
}

export const mobileDispatcherRequestPrefix =
  "Handle the following owner request as the Jones Code Orchestrator. \nJones mobile routing request v1: ";

export function readMobileDispatcherEnvelope(text: string) {
  if (!text.startsWith(mobileDispatcherRequestPrefix)) return null;
  const end = text.indexOf("\n", mobileDispatcherRequestPrefix.length);
  if (end <= mobileDispatcherRequestPrefix.length) return null;
  const separator = text.indexOf("\n\n", end);
  if (separator <= end) return null;
  return {
    id: text.slice(mobileDispatcherRequestPrefix.length, end),
    preamble: text.slice(end + 1, separator),
    body: text.slice(separator + 2),
  };
}
