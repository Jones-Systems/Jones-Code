import type { SuperwhisperArmStatus, SuperwhisperTarget } from "@t3tools/contracts";
import { ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { AnyRouter } from "@tanstack/react-router";
import { msg } from "gt-react";
import {
  DraftId,
  resolveLiveComposerDraftTarget,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { m, type MessageResolver } from "../../i18n/messages";
import { buildThreadRouteParams, resolveThreadRouteTarget } from "../../threadRoutes";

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

export function isShowingSuperwhisperThread(
  router: AnyRouter,
  thread: Exclude<ComposerThreadTarget, string>,
) {
  const route = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  return (
    route?.kind === "server" &&
    route.threadRef.environmentId === thread.environmentId &&
    route.threadRef.threadId === thread.threadId
  );
}

export function superwhisperOpenAction(router: AnyRouter, target: ComposerThreadTarget) {
  return {
    children: typeof target === "string" ? m(msg("Open draft")) : m(msg("Open thread")),
    onClick: () => {
      const current = resolveLiveComposerDraftTarget(target);
      if (current === null) return;
      if (typeof current === "string") {
        void router.navigate({ to: "/draft/$draftId", params: { draftId: current } });
      } else {
        void router.navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(current),
        });
      }
    },
  };
}

const notifiedArms = new Set<string>();

export function notifySuperwhisperArmEnded(arm: SuperwhisperArmStatus, router?: AnyRouter) {
  if ((arm.state !== "expired" && arm.state !== "held") || notifiedArms.has(arm.armId)) return;
  notifiedArms.add(arm.armId);
  const target = resolveLiveComposerDraftTarget(composerTargetForSuperwhisper(arm.target));
  toastManager.add(
    stackedThreadToast({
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
      ...(router && target !== null ? { actionProps: superwhisperOpenAction(router, target) } : {}),
    }),
  );
}
