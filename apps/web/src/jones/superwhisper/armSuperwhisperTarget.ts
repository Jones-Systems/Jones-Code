import type { AnyRouter } from "@tanstack/react-router";
import { getSuperwhisperTargetKey, type SuperwhisperTarget } from "@t3tools/contracts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { m } from "../../i18n/messages";
import { notifySuperwhisperArmEnded } from "./superwhisperPresentation";
import { getDesktopSuperwhisperBridge, useSuperwhisperStore } from "./superwhisperStore";

const armingTargets = new Set<string>();

export async function armSuperwhisperTarget(target: SuperwhisperTarget, router?: AnyRouter) {
  const bridge = getDesktopSuperwhisperBridge();
  if (!bridge) return;
  const targetKey = getSuperwhisperTargetKey(target);
  if (armingTargets.has(targetKey)) return;
  armingTargets.add(targetKey);
  try {
    if (target.kind === "draft") {
      useComposerDraftStore.getState().retainDraftThread(DraftId.make(target.draftId));
    }
    const arm = await bridge.arm({ target, modeProfile: "auto" });
    useSuperwhisperStore.getState().upsertArm(arm, true);
    notifySuperwhisperArmEnded(arm, router);
  } catch (error) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Couldn't arm Superwhisper")),
        description: thrownErrorMessage(error, m) ?? undefined,
      }),
    );
  } finally {
    armingTargets.delete(targetKey);
  }
}

export async function cancelSuperwhisperArm(armId: string) {
  const bridge = getDesktopSuperwhisperBridge();
  if (!bridge) return;
  try {
    const result = await bridge.cancel({ armId });
    const store = useSuperwhisperStore.getState();
    if (result.arm) store.upsertArm(result.arm);
    else store.removeArm(armId);
  } catch (error) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Couldn't cancel the Superwhisper recording")),
        description: thrownErrorMessage(error, m) ?? undefined,
      }),
    );
  }
}
