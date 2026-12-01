const SETTLE_SCRIPT_TIMEOUT_MS = 10 * 60 * 1000;
// No checkpoint status means "capturing". Completed, interrupted and cancelled runs need a ready checkpoint.
// Failed and rolled_back runs never gain one, so the durable `checkpoint.capture` outbox effect is the
// pending marker: they settle once no capture effect is pending, running or in an unknown state.
// Every other run status holds.
const CAPTURED_RUN_STATUSES: readonly string[] = ["completed", "cancelled", "interrupted"];
const UNCAPTURED_RUN_STATUSES: readonly string[] = ["failed", "rolled_back"];
const SETTLED_CAPTURE_EFFECT_STATUSES: readonly string[] = ["succeeded", "failed", "cancelled"];
export function finalCheckpointSettled(
  last: { readonly id: string; readonly status: string } | undefined,
  checkpoints: readonly { readonly runId: string | null; readonly status: string }[],
  // The thread's `checkpoint.capture` outbox effects; terminal rows may be omitted or pruned.
  captureEffects: readonly { readonly status: string }[],
): boolean {
  if (last === undefined) return true;
  if (CAPTURED_RUN_STATUSES.includes(last.status))
    return checkpoints.some((c) => c.runId === last.id && c.status === "ready");
  return (
    UNCAPTURED_RUN_STATUSES.includes(last.status) &&
    captureEffects.every((effect) => SETTLED_CAPTURE_EFFECT_STATUSES.includes(effect.status))
  );
}
export type SettlementScriptState = "pending" | "running" | "completed" | "failed" | "cancelled";
export function settlementAdmission(input: {
  script: SettlementScriptState;
  startedAt: number;
  now: number;
  checkpoint: "ready" | "pending" | "unavailable";
  enabled: boolean;
}) {
  if (input.script !== "completed")
    return {
      decision: "hold",
      reason:
        input.now - input.startedAt >= SETTLE_SCRIPT_TIMEOUT_MS
          ? "settle_script_unfinished"
          : "settle_script_pending",
    } as const;
  if (input.checkpoint !== "ready")
    return { decision: "hold", reason: "final_checkpoint_unfinished" } as const;
  return input.enabled
    ? ({ decision: "evaluate", reason: null } as const)
    : ({ decision: "propose", reason: "settlement_retirement_disabled" } as const);
}

// Missing historical metadata cannot issue a script or grant automatic removal.
export function legacySettlementAdmission(input: {
  settledAt: number;
  now: number;
  execute: boolean;
  ownerConfirmed: boolean;
}): string | null {
  if (!Number.isFinite(input.settledAt) || input.now - input.settledAt < SETTLE_SCRIPT_TIMEOUT_MS)
    return "settlement_intent_missing";
  return input.execute && !input.ownerConfirmed ? "legacy_settlement_confirmation_required" : null;
}
