import type {
  JonesRecoveryPreflight,
  JonesRecoveryPreflightInput,
} from "@t3tools/contracts/jones/jonesOperations";
import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import type { DesktopTelemetryRequestDesktopUpdate } from "@t3tools/contracts/resourceTelemetry";
import * as Effect from "effect/Effect";
import type {
  DesktopPreparedUpdateInstallResult,
  DesktopUpdates,
} from "../../updates/DesktopUpdatesService.ts";
import {
  awakeRefusal,
  holdAwake,
  identityRefusal,
  keychainRefusal,
  powerRefusal,
  runCommand,
  type RunCommand,
  type UnattendedRefusal,
} from "./guards.ts";

/** The recovery review expires after five minutes, and nothing else here may outlive it. */
const PROOF_MS = 5 * 60_000;

const STAGE_LOST: UnattendedRefusal = {
  guard: "stage-unavailable",
  reason: "The prepared build changed before it could be installed.",
};

const NOTHING_NEWER: UnattendedRefusal = {
  guard: "already-attempted",
  reason: "The newest available build already had its one unattended attempt.",
};
const PLAN_OPEN: UnattendedRefusal = {
  guard: "plan-open",
  reason: "An update plan or an earlier update step holds this laptop.",
};

type InstallResult = { accepted: boolean; completed: boolean; failed: boolean };

export interface UnattendedController {
  readonly busy: string | null;
  readonly state: {
    readonly downloadedVersion: string | null;
    readonly jones?: JonesUpdateState | undefined;
  };
  readonly unattendedTarget:
    | {
        readonly handle: string;
        readonly version: string;
        readonly sourceSha: string;
        readonly installedApp: string;
        readonly stagedApp: string;
        readonly recovery: JonesRecoveryPreflightInput;
      }
    | undefined;
  /** The newest build the last check found, even while an older one stays staged. */
  readonly latestAvailable: { readonly source: string } | undefined;
  readonly recoveryPreflight: (
    input: JonesRecoveryPreflightInput,
  ) => Promise<JonesRecoveryPreflight>;
}

/**
 * The laptop's side of an install nobody confirmed. `readiness` proves every guard for one exact
 * stage without changing anything; `install` needs that fresh proof, repeats the guards that can
 * change in a moment, and keeps the laptop awake through the swap.
 */
export function createUnattendedInstall(options: {
  readonly controller: UnattendedController;
  /** True while an install plan or an unsettled native step holds this laptop or this build. */
  readonly planHolds: (sourceSha: string) => Promise<boolean>;
  readonly install: (handle: string, preflightId: string) => Promise<InstallResult>;
  /** Background preparation's own replacement of this exact stage with this exact build. */
  readonly replaceStage: (handle: string, source: string) => Promise<UnattendedRefusal | undefined>;
  readonly now: () => number;
  readonly run?: RunCommand;
  readonly hold?: () => Promise<(() => void) | undefined>;
}) {
  const { controller } = options;
  const run = options.run ?? runCommand;
  const hold = options.hold ?? (() => holdAwake());
  let proof:
    | { readonly handle: string; readonly preflightId: string; readonly provedAt: number }
    | undefined;

  /** The guards that can change from one minute to the next. */
  const momentary = async (handle: string): Promise<UnattendedRefusal | undefined> => {
    if (controller.busy !== null)
      return { guard: "update-in-progress", reason: "Another update step was already running." };
    const target = controller.unattendedTarget;
    if (target === undefined || target.handle !== handle) return STAGE_LOST;
    const outcome = controller.state.jones?.outcome;
    if (
      outcome !== undefined &&
      outcome.status !== "committed" &&
      outcome.targetVersion === target.version
    )
      return {
        guard: "failed-before",
        reason: "An earlier installation of this build was rolled back or blocked.",
      };
    const refusal =
      (await powerRefusal(run)) ?? (await awakeRefusal(run)) ?? (await keychainRefusal(run));
    if (refusal !== undefined) return refusal;
    return (await options.planHolds(target.sourceSha).catch(() => true)) ? PLAN_OPEN : undefined;
  };

  const readiness = async (handle: string): Promise<UnattendedRefusal | undefined> => {
    proof = undefined;
    const refusal = await momentary(handle);
    if (refusal !== undefined) return refusal;
    const target = controller.unattendedTarget;
    if (target === undefined) return STAGE_LOST;
    const identity = await identityRefusal(run, {
      installed: target.installedApp,
      staged: target.stagedApp,
    });
    if (identity !== undefined) return identity;
    const provedAt = options.now();
    let preflight: JonesRecoveryPreflight;
    try {
      preflight = await controller.recoveryPreflight(target.recovery);
    } catch {
      return {
        guard: "recovery-unproved",
        reason: "A recovery copy for this installation could not be proved.",
      };
    }
    const policy = preflight.policies.cloneOrCopy;
    if (!policy.admissible)
      return {
        guard: "recovery-refused",
        reason: policy.reason ?? "There was not enough room for a recovery copy.",
      };
    proof = { handle, preflightId: preflight.preflightId, provedAt };
    return undefined;
  };

  /**
   * Swaps a stage that already had its attempt for a newer build that has not. The caller names
   * only a stage the overnight pass selected itself.
   */
  const replace = async (
    handle: string,
    attemptedSources: ReadonlyArray<string>,
  ): Promise<UnattendedRefusal | undefined> => {
    proof = undefined;
    const target = controller.unattendedTarget;
    if (target === undefined || target.handle !== handle) return STAGE_LOST;
    const latest = controller.latestAvailable?.source;
    if (latest === undefined || latest === target.sourceSha || attemptedSources.includes(latest))
      return NOTHING_NEWER;
    if (await options.planHolds(latest).catch(() => true)) return PLAN_OPEN;
    return options.replaceStage(handle, latest).catch(() => ({
      guard: "stage-kept",
      reason: "Whether the failed build was replaced is unknown, so nothing was installed.",
    }));
  };

  const install = async (
    handle: string,
  ): Promise<InstallResult & { readonly refusal?: UnattendedRefusal }> => {
    const refused = (refusal: UnattendedRefusal) => ({
      accepted: false,
      completed: false,
      failed: false,
      refusal,
    });
    const current = proof;
    // One proof admits one install.
    proof = undefined;
    if (
      current === undefined ||
      current.handle !== handle ||
      options.now() - current.provedAt >= PROOF_MS
    )
      return refused({
        guard: "guards-expired",
        reason: "The laptop's readiness was checked too long before the installation.",
      });
    const refusal = await momentary(handle);
    if (refusal !== undefined) return refused(refusal);
    const release = await hold();
    if (release === undefined)
      return refused({
        guard: "sleep-hold-unavailable",
        reason: "The laptop could not be kept awake for the installation.",
      });
    try {
      const { accepted, completed, failed } = await options.install(handle, current.preflightId);
      if (!accepted) release();
      return { accepted, completed, failed };
    } catch (cause) {
      release();
      throw cause;
    }
  };
  return { readiness, replace, install };
}

const UNSUPPORTED: UnattendedRefusal = {
  guard: "guards-unavailable",
  reason: "This desktop app cannot check whether the laptop is ready.",
};

export interface DesktopUnattendedInstall {
  readonly readiness: (handle: string) => Effect.Effect<UnattendedRefusal | undefined>;
  readonly replace: (
    handle: string,
    attemptedSources: ReadonlyArray<string>,
  ) => Effect.Effect<UnattendedRefusal | undefined>;
  readonly install: (
    handle: string,
  ) => Effect.Effect<DesktopPreparedUpdateInstallResult & { readonly refusal?: UnattendedRefusal }>;
}

/** The terminal report for a readiness or replacement request. */
export const answerUnattended = Effect.fn("UnattendedInstall.answer")(function* (
  updates: DesktopUpdates["Service"],
  request: Pick<
    DesktopTelemetryRequestDesktopUpdate,
    "action" | "stagedHandle" | "attemptedSources"
  >,
) {
  const { unattended } = updates;
  const { stagedHandle, attemptedSources } = request;
  let refusal: UnattendedRefusal | undefined = UNSUPPORTED;
  if (unattended !== undefined && stagedHandle !== undefined) {
    if (request.action === "unattended-readiness")
      refusal = yield* unattended.readiness(stagedHandle);
    // Without the list, the newest build could be one that already failed.
    else if (attemptedSources !== undefined)
      refusal = yield* unattended.replace(stagedHandle, attemptedSources);
  }
  return refusal === undefined
    ? { outcome: "ready-to-install" as const }
    : { outcome: "failed" as const, reason: refusal.reason, unattendedGuard: refusal.guard };
});

/** A committed install of the prepared stage; one nobody confirmed goes through the guards. */
export const installCommitted = Effect.fn("UnattendedInstall.installCommitted")(function* (
  updates: DesktopUpdates["Service"],
  prepared: { readonly downloadedVersion: string; readonly stagedHandle?: string },
  unattended: boolean,
): Effect.fn.Return<DesktopPreparedUpdateInstallResult & { readonly refusal?: UnattendedRefusal }> {
  if (!unattended)
    return yield* updates.installPrepared(prepared.downloadedVersion, prepared.stagedHandle);
  if (updates.unattended === undefined || prepared.stagedHandle === undefined)
    return {
      accepted: false,
      completed: false,
      failed: false,
      state: yield* updates.getState,
      refusal: UNSUPPORTED,
    };
  return yield* updates.unattended.install(prepared.stagedHandle);
});
