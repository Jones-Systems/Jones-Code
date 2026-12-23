import * as Schema from "effect/Schema";

/**
 * Why a thread still owes its checkout to a later answer, wake or owner. Names are stable: external
 * cleanup tools key protect lists on them. The server's own retirement and storage-cleanup guards
 * hold on every reason except `unsettled`, which alone is advisory.
 */
export const CheckoutOwedReason = Schema.Literals([
  "pending_input",
  "pr_watch",
  "pinned",
  "live_or_queued_work",
  "pending_dependency",
  "unsettled",
]);
export type CheckoutOwedReason = typeof CheckoutOwedReason.Type;
