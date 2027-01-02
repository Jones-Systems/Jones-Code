import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  SuperwhisperArmStatus,
  SuperwhisperTarget,
} from "@t3tools/contracts/jones/superwhisper";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { AnyRouter } from "@tanstack/react-router";
import { msg } from "gt-react";
import {
  DraftId,
  resolveLiveComposerDraftTarget,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { toastManager } from "../../components/ui/toast";
import { type MessageResolver } from "../../i18n/messages";
import { m } from "../i18n/messages";
import { readCaptureRecords, removeCaptureRecord, type CaptureRecord } from "./captureRecords";
import { superwhisperTargetToast } from "./SuperwhisperToastLink";
import { settleInterruptedCapture } from "./superwhisperLosses";
import { useSuperwhisperStore } from "./superwhisperStore";

export function composerTargetForSuperwhisper(target: SuperwhisperTarget): ComposerThreadTarget {
  return target.kind === "draft"
    ? DraftId.make(target.draftId)
    : scopeThreadRef(target.environmentId, ThreadId.make(target.threadId));
}

export function superwhisperArmLabel(
  arm: SuperwhisperArmStatus | null,
  resolve: MessageResolver = m,
) {
  switch (arm?.state) {
    case "armed":
      return resolve(msg("Waiting…"));
    case "bound":
      return resolve(msg("Recording…"));
    case "stabilizing":
      return resolve(msg("Post-processing…"));
    case "delivering":
      return resolve(msg("Sending…"));
    default:
      return null;
  }
}

/** A deleted thread has no draft to keep the text in. */
export const deletedThreadText = () =>
  [
    m(msg("Couldn't send Superwhisper recording")),
    m(msg("This thread was deleted. The recording is still available in Superwhisper.")),
  ] as const;

/** The app reloaded or quit once the text had left the draft or the question. */
export const interruptedSendText = () =>
  [
    m(msg("Superwhisper recording may not have been sent")),
    m(
      msg(
        "Jones Code closed while sending it. Check the thread. The recording is still in Superwhisper.",
      ),
    ),
  ] as const;

export const archivedThreadText = () =>
  m(msg("This thread is archived, so nothing was sent. Unarchive it to send the draft."));

function lostCaptureText(step: Exclude<CaptureRecord["step"], "handled">) {
  switch (step) {
    case "waiting":
      return {
        title: m(msg("Superwhisper recording not attached")),
        description: m(
          msg(
            "Jones Code closed before the transcript arrived. Anything you recorded is still in Superwhisper.",
          ),
        ),
      };
    case "drafted":
      return {
        title: m(msg("Superwhisper recording kept in draft")),
        description: m(msg("Jones Code closed before it was sent. Review the draft and send it.")),
      };
    case "sending": {
      const [title, description] = interruptedSendText();
      return { title, description };
    }
  }
}

/** Reports captures from an earlier run that the desktop no longer has, until each is dismissed. */
export function notifyLostSuperwhisperCaptures(armIds: ReadonlyArray<string>, router: AnyRouter) {
  const records = readCaptureRecords();
  const { armsById } = useSuperwhisperStore.getState();
  for (const armId of armIds) {
    const record = records[armId];
    if (!record || armsById[armId]) continue;
    settleInterruptedCapture(armId, record);
    if (record.step === "handled") {
      removeCaptureRecord(armId);
      continue;
    }
    toastManager.add({
      ...superwhisperTargetToast({
        type: "warning",
        ...lostCaptureText(record.step),
        timeout: 0,
        router,
        target: resolveLiveComposerDraftTarget(composerTargetForSuperwhisper(record.target)),
        fallbackLabel: undefined,
        data: { explicitDismissOnly: true, onClose: () => removeCaptureRecord(armId) },
      }),
      id: `superwhisper-lost-${armId}`,
    });
  }
}

/** A capture that still waits can have something to say, such as that its recording failed. */
export function notifySuperwhisperArmWaiting(arm: SuperwhisperArmStatus, router: AnyRouter) {
  if (arm.state !== "armed" || arm.reason === null) return;
  toastManager.add({
    ...superwhisperTargetToast({
      type: "warning",
      title: m(msg("Waiting for Superwhisper")),
      description: arm.reason,
      router,
      target: resolveLiveComposerDraftTarget(composerTargetForSuperwhisper(arm.target)),
      fallbackLabel: arm.target.label,
    }),
    id: `superwhisper-waiting-${arm.armId}`,
  });
}

const notifiedArms = new Set<string>();

export function notifySuperwhisperArmEnded(arm: SuperwhisperArmStatus, router?: AnyRouter) {
  if ((arm.state !== "expired" && arm.state !== "held") || notifiedArms.has(arm.armId)) return;
  notifiedArms.add(arm.armId);
  const target = resolveLiveComposerDraftTarget(composerTargetForSuperwhisper(arm.target));
  toastManager.add(
    superwhisperTargetToast({
      type: "warning",
      title:
        arm.state === "expired"
          ? // With a delivery, the transcript was used and the reason only describes its quality.
            arm.deliveryId === null
            ? m(msg("Superwhisper recording timed out"))
            : m(msg("Superwhisper recording may be incomplete"))
          : m(msg("Superwhisper recording is on hold")),
      description:
        arm.reason ??
        (arm.state === "expired"
          ? m(msg("No completed recording arrived in time. Arm Superwhisper again to retry."))
          : m(msg("Check the Superwhisper recordings folder and try again."))),
      router,
      target,
      fallbackLabel: arm.target.label,
    }),
  );
}
