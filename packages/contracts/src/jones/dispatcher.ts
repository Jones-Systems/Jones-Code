import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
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
