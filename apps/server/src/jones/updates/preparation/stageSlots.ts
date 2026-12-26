// oxlint-disable effecttsgo/node-builtin-import -- Runs inside the preparation worker beside the sweep.
import * as NodePath from "node:path";
import {
  decodeServiceState,
  SERVICE_STATE_FILE,
  type ServiceState,
} from "../../../cloud/serviceProtocol.ts";
import type { StageReservation } from "../../cloud/stageStorage.ts";
import { stageSelectionReferences, type StageSelectionReferences } from "../stagedSelection.ts";
import { readTerminalRelease } from "./lifecycle.ts";
import { readBoundedJson } from "./protocol.ts";

/** Why a finished download still needs its slot. */
export type StageSlotHold =
  | "installing"
  | "waiting-for-install"
  | "ready"
  | "undone"
  | "running"
  | "rollback";

/**
 * The reason this slot may not be freed, or `undefined` once no install can select its build and
 * neither the running version nor its rollback is that build. The caller proved the download ended.
 */
export function stageSlotHold(
  reservation: StageReservation,
  state: ServiceState,
  references: StageSelectionReferences,
): StageSlotHold | undefined {
  const { version } = reservation;
  const { update } = state;
  if (update?.status === "pending")
    return update.targetVersion === version ? "installing" : "waiting-for-install";
  // An installed legacy build no longer needs its slot. A promoted private one keeps the sweep's
  // stricter rule: only the commit of that exact handle frees it.
  if (state.activeVersion === version)
    return reservation.mode === "legacy" || update?.status === "committed" ? undefined : "running";
  const selected =
    reservation.mode === "legacy"
      ? references.versions.has(version)
      : references.referenced.has(reservation.handle);
  // An install that was undone leaves its selection behind; it is not a fresh ready build.
  if (selected)
    return update !== undefined && update.status !== "committed" && update.targetVersion === version
      ? "undone"
      : "ready";
  if (update?.status === "committed" && update.fromVersion === version) return "rollback";
  return undefined;
}

const HOLD_TEXT: Record<StageSlotHold | "unfinished" | "releasing" | "unknown", string> = {
  installing: "is being installed",
  "waiting-for-install": "stays until the current install finishes",
  ready: "is downloaded and ready to install",
  undone: "was installed and then undone, and is still selected",
  running: "is the build this server runs",
  rollback: "is the build this server goes back to if the current one fails",
  unfinished: "is still downloading, or its download has not been confirmed stopped",
  releasing: "is no longer needed, so the next cleanup should clear its slot",
  unknown: "could not be checked, so its slot was kept",
};

/** What holds each slot, and the one thing that helps. Never names a ready build that is not there. */
export async function describeFullStageSlots(
  baseDir: string,
  held: ReadonlyArray<StageReservation>,
): Promise<string> {
  const reasons: Array<{ version: string; reason: keyof typeof HOLD_TEXT }> = [];
  for (const reservation of held) {
    let reason: keyof typeof HOLD_TEXT;
    try {
      const state = decodeServiceState(
        await readBoundedJson(NodePath.join(baseDir, "runtime", SERVICE_STATE_FILE), 64 * 1024),
      );
      if (!(await readTerminalRelease(baseDir, reservation.handle))) reason = "unfinished";
      else if (state === undefined) reason = "unknown";
      else
        reason =
          stageSlotHold(
            reservation,
            state,
            await stageSelectionReferences(
              baseDir,
              (binding) => binding.activeVersion === state.activeVersion,
            ),
          ) ?? "releasing";
    } catch {
      reason = "unknown";
    }
    reasons.push({ version: reservation.version, reason });
  }
  const has = (...wanted: ReadonlyArray<keyof typeof HOLD_TEXT>) =>
    reasons.some(({ reason }) => wanted.includes(reason));
  const ready = reasons.find(({ reason }) => reason === "ready");
  const next =
    ready !== undefined
      ? `Install build ${ready.version} to free a slot.`
      : has("releasing")
        ? "No build is ready to install. Try the download again in a minute."
        : has("installing", "waiting-for-install", "unfinished")
          ? "No build is ready to install. Try again when that work has finished."
          : "No build is ready to install, so installing cannot free a slot.";
  return [
    "Both server update slots are in use, so new downloads are paused.",
    ...reasons.map(({ version, reason }) => `Build ${version} ${HOLD_TEXT[reason]}.`),
    next,
  ].join(" ");
}
