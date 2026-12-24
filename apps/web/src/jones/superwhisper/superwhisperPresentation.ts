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
import { superwhisperTargetToast } from "./SuperwhisperToastLink";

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
          ? m(msg("Superwhisper recording timed out"))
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
