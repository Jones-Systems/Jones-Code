import * as Schema from "effect/Schema";
import type { PreviewTabId } from "../preview.ts";

export const ActionId = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isNonEmpty(),
  Schema.isMaxLength(128),
);

export const OptionalPreviewActionId = Schema.optional(ActionId).annotate({
  description: "With tabId. See preview_status.",
});

export interface PreviewActionLookup {
  readonly tabId: PreviewTabId;
  readonly actionId: string;
}

// Only known pre-action refusals. Host text and arbitrary detail can contain page data.
export const PreviewActionErrorCode = Schema.Literals([
  "timeout",
  "executionError",
  "interrupted",
  "humanControl",
  "agentMismatch",
  "unclaimedTab",
  "tabRequired",
  "dialogPending",
  "tabLimit",
  "unknownOutcome",
  "staleRef",
]);

export const PreviewActionReceipt = Schema.Union([
  Schema.Struct({ state: Schema.Literals(["not_started", "running", "completed", "unknown"]) }),
  Schema.Struct({ state: Schema.Literal("failed"), errorCode: PreviewActionErrorCode }),
]);
export type PreviewActionReceipt = typeof PreviewActionReceipt.Type;

export class PreviewActionRefusal extends Schema.TaggedError<PreviewActionRefusal>()(
  "PreviewActionRefusal",
  {
    code: Schema.Literals(["action_tab_unavailable", "action_id_conflict", "action_receipts_full"]),
    message: Schema.String,
  },
) {}
