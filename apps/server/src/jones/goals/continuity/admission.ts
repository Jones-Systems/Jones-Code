import type {
  ContinuityOwner,
  ContinuityRecoveryCapability,
} from "@t3tools/contracts/jones/goalContinuity";
import type { ContinuityRequirement } from "@t3tools/provider-core/server/jones/GoalContinuityContext";

/** Delivery history is checked even when the current record was retired. */
export function continuityAdmissionRefusal(
  requirement: ContinuityRequirement,
  owner: ContinuityOwner | null,
  transfersConversation = false,
): string | undefined {
  if (requirement.outcome === "hold") return requirement.reason;
  if (requirement.outcome === "absent") return undefined;
  if (transfersConversation || owner === null) return "binding_changed";
  const expected = requirement.owner;
  return expected.environmentId === owner.environmentId &&
    expected.threadId === owner.threadId &&
    expected.providerInstanceId === owner.providerInstanceId &&
    expected.providerThreadId === owner.providerThreadId &&
    expected.driver === owner.driver &&
    expected.nativeThreadId === owner.nativeThreadId
    ? undefined
    : "binding_changed";
}

export function continuityRecoveryCapability(
  driver: string,
  strongIdentity: boolean,
): ContinuityRecoveryCapability {
  return {
    strongIdentity,
    turnStart: driver === "codex" && strongIdentity ? "fresh_context" : "unsupported",
    compaction: driver === "codex" && strongIdentity ? "fresh_context_injection" : "unsupported",
    strictPreResumptionBarrier: "unsupported",
  };
}

/** Why a goal's start was held, in words the user can act on. Nothing was sent in any of these. */
export function continuityHeldMessage(hold: string | undefined): string {
  switch (hold) {
    case "delivery_pending":
      return "An earlier goal recovery message is still being delivered. No provider work was started.";
    case "delivery_unknown":
      return "T3 Code cannot confirm whether an earlier goal recovery message reached the agent. No provider work was started.";
    case "recovery_required":
      return "An earlier goal recovery message was not delivered, so the goal must be recovered first. No provider work was started.";
    case "detached":
      return "This thread's goal record is detached from its conversation. No provider work was started.";
    case "terminal":
      return "This thread's goal record is already closed. No provider work was started.";
    case "binding_changed":
      return "This thread's goal belongs to a different provider conversation. No provider work was started.";
    case "corrupt_snapshot":
      return "This thread's goal record is damaged and cannot be used. No provider work was started.";
    case "unavailable":
      return "This thread's goal record could not be read. No provider work was started.";
    case "recovery_unsupported":
      return "This provider cannot restore the goal in a new turn. No provider work was started.";
    default:
      return "This thread's goal could not be checked. No provider work was started.";
  }
}
