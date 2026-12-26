import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";

/**
 * - `any`: the thread may gain, change or lose an item, so it is always read again.
 * - `listed`: only an item the thread already has can change, so an unlisted thread is skipped.
 * - `none`: nothing the inbox shows depends on it.
 */
export type AttentionInboxImpact = "any" | "listed" | "none";

/**
 * Whether an event makes the inbox read its thread again. Streaming output must stay `none`.
 * Guard holds report through `GuardHoldService.subscribeChanges`. A hold's expiry and the voice
 * origin of an approval's run have no event, so the live refresh checks those by the clock.
 */
export const attentionInboxImpact = (event: OrchestrationV2DomainEvent): AttentionInboxImpact => {
  switch (event.type) {
    // Questions and approvals opening and ending; a run ends secret cards and fails saved answers.
    case "runtime-request.updated":
    case "run.created":
    case "run.updated":
      return "any";
    case "turn-item.updated":
      switch (event.payload.type) {
        case "approval_request":
        case "user_input_request":
        case "secret_request":
        case "link_request":
        // A link card covers an older question until the owner writes again.
        case "user_message":
          return "any";
        // The reason for a failed start, and the stop that dismisses it.
        case "error":
        case "run_interrupt_request":
          return "listed";
        default:
          return "none";
      }
    // An attempt that reached the provider can only end a failed start.
    case "run-attempt.created":
    case "run-attempt.updated":
    case "provider-turn.updated":
      return "listed";
    case "thread.visit-recorded":
    case "thread.pull-request-link-updated":
      return "none";
    default:
      // The rest of `thread.*` carries the whole thread, so any can archive, settle, reopen or rename it.
      return event.type.startsWith("thread.") ? "any" : "none";
  }
};
