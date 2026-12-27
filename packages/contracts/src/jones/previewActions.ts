import * as Schema from "effect/Schema";
import { PreviewTabId } from "../preview.ts";

const ActionId = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isNonEmpty(),
  Schema.isMaxLength(128),
);

export const OptionalPreviewActionId = Schema.optional(ActionId).annotate({
  description: "With tabId, deduplicate this action. After a lost reply use preview_action_status.",
});

export const PreviewActionLookup = Schema.Struct({ tabId: PreviewTabId, actionId: ActionId });
export type PreviewActionLookup = typeof PreviewActionLookup.Type;

// Only fixed error codes cross this boundary. Host error text and detail can contain page data.
export const PreviewActionErrorCode = Schema.Literals([
  "PreviewAutomationControlInterruptedError",
  "PreviewAutomationInvalidSelectorError",
  "PreviewAutomationTargetNotEditableError",
  "PreviewAutomationTimeoutError",
  "PreviewAutomationResultTooLargeError",
  "PreviewAutomationExecutionError",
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
