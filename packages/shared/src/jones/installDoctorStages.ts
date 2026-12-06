/**
 * How the native helper's recovery classifier settles each recorded install stage, and the
 * doctor's guidance for each hold. The desktop totality test fails when the helper records a
 * stage missing here, so a new stage cannot fall through to an unexplained hold.
 */

export type InstallStageClassification =
  /** The attempt finished; the classifier reports it clean. */
  | { readonly class: "terminal" }
  /** Pre-swap: the doctor can prove nothing changed and settle the attempt. */
  | { readonly class: "abort-clean" }
  /** The admitted target is live; only recovery reserves remain to release. */
  | { readonly class: "roll-forward" }
  /** Needs an operator; the doctor never changes it. */
  | { readonly class: "hold"; readonly reason: string };

/**
 * Manual-install receipt phases. A failed attempt records `held` with the
 * phase it stopped at as `stoppedAt`; the classifier uses that stage.
 */
export const MANUAL_INSTALL_STAGES = {
  preparing: { class: "abort-clean" },
  paired: { class: "abort-clean" },
  "swap-intent": { class: "hold", reason: "mid-swap" },
  swapped: { class: "hold", reason: "mid-swap" },
  "admission-intent": { class: "roll-forward" },
  "launch-intent": { class: "roll-forward" },
  launched: { class: "terminal" },
} as const satisfies Record<string, InstallStageClassification>;

/** The receipt phase that wraps a failed manual attempt; its `stoppedAt` names the stage. */
export const MANUAL_INSTALL_FAILURE_PHASE = "held";

/**
 * Warm activation journal phases. A journal that resumed or rolled back is
 * finished unless its recovery reserve cleanup is held: a held resume rolls
 * forward and a held rollback is a hold. Every other phase is the hold
 * `activation-<phase>`.
 */
export const WARM_ACTIVATION_STAGES = {
  intent: { class: "hold", reason: "activation-intent" },
  preparing: { class: "hold", reason: "activation-preparing" },
  quiescent: { class: "hold", reason: "activation-quiescent" },
  paired: { class: "hold", reason: "activation-paired" },
  "swap-intent": { class: "hold", reason: "activation-swap-intent" },
  swapped: { class: "hold", reason: "activation-swapped" },
  trial: { class: "hold", reason: "activation-trial" },
  validated: { class: "hold", reason: "activation-validated" },
  committed: { class: "hold", reason: "activation-committed" },
  "resume-intent": { class: "hold", reason: "activation-resume-intent" },
  "rollback-intent": { class: "hold", reason: "activation-rollback-intent" },
  blocked: { class: "hold", reason: "activation-blocked" },
  resumed: { class: "terminal" },
  "rolled-back": { class: "terminal" },
} as const satisfies Record<string, InstallStageClassification>;

/** Warm stages whose held recovery reserve cleanup changes the classification. */
export const WARM_HELD_CLEANUP_STAGES = {
  resumed: { class: "roll-forward" },
  "rolled-back": { class: "hold", reason: "activation-rolled-back" },
} as const satisfies Record<string, InstallStageClassification>;

const SETTLE =
  "follow the held-receipt settlement steps in docs/operations/fleet-update.md before installing again";

const warmHint = (stage: string) =>
  `The update stopped at ${stage}; the desktop reconciles it on its next start. If it stays held, ${SETTLE}.`;

/** Operator guidance for each hold a stage or the transaction stores can produce. */
export const INSTALL_DOCTOR_HOLD_HINTS: Readonly<Record<string, string>> = {
  "mid-swap": `The app bundle was being replaced when the install stopped; neither generation is proved. Do not retry; ${SETTLE}.`,
  "unknown-phase": `This receipt records a phase the helper does not know; it may be newer than this helper. Run the doctor with --helper from the build that wrote it, or ${SETTLE}.`,
  "maintenance-pending":
    "A cold maintenance transaction is pending; start Jones Code so it reconciles, then run the doctor again.",
  "activation-pending":
    "An update wrote its activation intent but no journal; start Jones Code so it reconciles, then run the doctor again.",
  "cold-or-unknown-transaction": `This transaction is a cold or unknown kind the doctor does not settle; ${SETTLE}.`,
  "retirement-pending":
    "An older update's retirement started but has no receipt; start Jones Code so it finishes retirement, then run the doctor again.",
  ...Object.fromEntries(
    [...Object.entries(WARM_ACTIVATION_STAGES), ...Object.entries(WARM_HELD_CLEANUP_STAGES)]
      .filter(([, stage]) => stage.class === "hold")
      .map(([name, stage]) => [(stage as { reason: string }).reason, warmHint(name)]),
  ),
};

/** Guidance for a hold whose reason names a failed invariant rather than a stage. */
const INSTALL_DOCTOR_INVARIANT_HINT = `A recovery invariant failed (the reason names it), so the doctor cannot prove a settlement; ${SETTLE}.`;

export function installDoctorHoldHint(reason: string | undefined): string {
  return (
    (reason === undefined ? undefined : INSTALL_DOCTOR_HOLD_HINTS[reason]) ??
    INSTALL_DOCTOR_INVARIANT_HINT
  );
}
