import type { AnyRouter } from "@tanstack/react-router";
import {
  getSuperwhisperTargetKey,
  type SuperwhisperArmStatus,
  type SuperwhisperTarget,
} from "@t3tools/contracts/jones/superwhisper";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { m } from "../i18n/messages";
import { removeCaptureRecord } from "./captureRecords";
import { bindHandSendToCapture, forgetHandSendOfStart } from "./lateTranscriptReview";
import { discardUnboundQuestionMarks } from "./questionMarks";
import { notifySuperwhisperArmEnded } from "./superwhisperPresentation";
import {
  getDesktopSuperwhisperBridge,
  resolveSuperwhisperTargetKey,
  useSuperwhisperStore,
} from "./superwhisperStore";

const enterStarts = new Map<symbol, Promise<boolean>>();
const enterDeliveries = new Map<string, Promise<boolean>>();

export interface SuperwhisperArmOptions {
  readonly keepCapture?: Promise<boolean> | undefined;
  readonly recordingIdentity?: string | undefined;
}

export function superwhisperEnterDeliveryDecision(armId: string): Promise<boolean> | undefined {
  return enterDeliveries.get(armId);
}

function holdEnterDelivery(armId: string, keepCapture: Promise<boolean>) {
  enterDeliveries.set(
    armId,
    keepCapture.then((keep) => {
      if (keep) enterDeliveries.delete(armId);
      else void cancelSuperwhisperArm(armId);
      return keep;
    }),
  );
}

// The desktop can announce the cancellable arm before its setup call returns.
export function receiveSuperwhisperArm(arm: SuperwhisperArmStatus, snapshot = false) {
  const store = useSuperwhisperStore.getState();
  store.upsertArm(arm, snapshot);
  const key = getSuperwhisperTargetKey(arm.target);
  const current = useSuperwhisperStore.getState();
  const pending = current.pendingByTarget[key];
  if (!pending || current.armIdByTargetKey[key] !== arm.armId) return;
  bindHandSendToCapture(pending.id, arm.armId);
  if (pending.phase === "cancel-requested") {
    void cancelSuperwhisperArm(arm.armId);
  } else if (pending.phase === "starting") {
    const keepCapture = enterStarts.get(pending.id);
    // A new setup announces its arm before it can deliver. A reply can return a capture
    // that already existed, so it cannot confer ownership on the Enter press.
    if (keepCapture && !snapshot && arm.state === "armed" && arm.reason === null) {
      holdEnterDelivery(arm.armId, keepCapture);
    }
    store.clearPending(key, pending.id);
  }
}

export function toggleSuperwhisperTarget(target: SuperwhisperTarget, router?: AnyRouter) {
  const key = resolveSuperwhisperTargetKey(target);
  const store = useSuperwhisperStore.getState();
  const pending = store.pendingByTarget[key];
  if (pending) {
    if (pending.phase === "starting") {
      store.setPending(key, { ...pending, phase: "cancel-requested" });
    }
    return;
  }
  const armId = store.armIdByTargetKey[key];
  if (!armId) void armSuperwhisperTarget(target, router);
  // A transcript on its way to the server can no longer be stopped.
  else if (store.armsById[armId]?.state !== "delivering") void cancelSuperwhisperArm(armId);
}

export async function armSuperwhisperTarget(
  target: SuperwhisperTarget,
  router?: AnyRouter,
  { keepCapture, recordingIdentity }: SuperwhisperArmOptions = {},
) {
  const bridge = getDesktopSuperwhisperBridge();
  if (!bridge) return;
  const targetKey = resolveSuperwhisperTargetKey(target);
  const store = useSuperwhisperStore.getState();
  if (store.pendingByTarget[targetKey] || store.armIdByTargetKey[targetKey]) return;
  const id = Symbol();
  if (keepCapture) enterStarts.set(id, keepCapture);
  store.setPending(targetKey, { id, phase: "starting" });
  try {
    if (target.kind === "draft") {
      useComposerDraftStore.getState().retainDraftThread(DraftId.make(target.draftId));
    }
    const arm = await bridge.arm({
      target,
      modeProfile: "auto",
      ...(recordingIdentity === undefined ? {} : { recordingIdentity }),
    });
    receiveSuperwhisperArm(arm, true);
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
    enterStarts.delete(id);
    // Only a pending start can still get its capture, so a send without one has nowhere to go.
    forgetHandSendOfStart(id);
    store.clearPending(targetKey, id);
    discardUnboundQuestionMarks(targetKey);
  }
}

export async function cancelSuperwhisperArm(armId: string) {
  const bridge = getDesktopSuperwhisperBridge();
  const store = useSuperwhisperStore.getState();
  const arm = store.armsById[armId];
  if (!bridge || !arm) return;
  const key = getSuperwhisperTargetKey(arm.target);
  // A click from the previous render can race the native transition to delivering.
  if (store.pendingByTarget[key]?.phase === "cancelling") return;
  const id = Symbol();
  store.setPending(key, { id, phase: "cancelling", armId });
  // A window that reloads before the reply has lost nothing. A failed cancel records it again.
  removeCaptureRecord(armId);
  let reconcile = false;
  try {
    const result = await bridge.cancel({ armId });
    if (result.cancelled || !result.arm) {
      const { state } = useSuperwhisperStore.getState().armsById[armId] ?? arm;
      store.removeArm(armId, "cancelled");
      enterDeliveries.delete(armId);
      if (state === "stabilizing" || state === "delivering") {
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: m(msg("Transcript not sent")),
            description: m(msg("The recording is still in Superwhisper.")),
          }),
        );
      }
    } else {
      store.upsertArm(result.arm, true);
      reconcile = true;
    }
  } catch (error) {
    reconcile = true;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Couldn't cancel the Superwhisper recording")),
        description: thrownErrorMessage(error, m) ?? undefined,
      }),
    );
  } finally {
    store.clearPending(key, id);
    // Replay any delivery suppressed by this optimistic cancellation.
    if (reconcile) useSuperwhisperStore.getState().reconcile?.();
  }
}
