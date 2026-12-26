import { useRouter } from "@tanstack/react-router";
import type {
  DesktopSuperwhisperBridge,
  SuperwhisperDeliveryPayload,
  SuperwhisperEvent,
} from "@t3tools/contracts/jones/superwhisper";
import { useEffect, useEffectEvent } from "react";
import { useComposerDraftStore } from "../../composerDraftStore";
import { subscribeDocumentReturn } from "../../lib/documentActivity";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { usePendingTurn } from "../pendingSends/usePendingTurn";
import { cancelSuperwhisperArm, receiveSuperwhisperArm } from "./armSuperwhisperTarget";
import { readCaptureRecords } from "./captureRecords";
import { clearComposerCursor, migrateComposerCursor } from "./composerCursor";
import { dispatchSuperwhisperTranscript } from "./dispatchSuperwhisperTranscript";
import { trackTyping } from "./finishQuestionFill";
import { startQuestionCaptureLeader } from "./questionCaptureRelay";
import {
  notifyLostSuperwhisperCaptures,
  notifySuperwhisperArmEnded,
  notifySuperwhisperArmWaiting,
} from "./superwhisperPresentation";
import { getDesktopSuperwhisperBridge, useSuperwhisperStore } from "./superwhisperStore";

const DELIVERING_RECONCILE_INTERVAL_MS = 3_000;

export function SuperwhisperCoordinator() {
  const router = useRouter();
  const sendTurn = usePendingTurn();
  const respondToUserInput = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const hasDeliveringArm = useSuperwhisperStore((state) =>
    Object.values(state.armsById).some((arm) => arm.state === "delivering"),
  );
  const deliver = useEffectEvent(
    (bridge: DesktopSuperwhisperBridge, delivery: SuperwhisperDeliveryPayload) => {
      void dispatchSuperwhisperTranscript(delivery, {
        bridge,
        router,
        sendTurn,
        respondToUserInput,
      });
    },
  );
  const handleEvent = useEffectEvent(
    (bridge: DesktopSuperwhisperBridge, event: SuperwhisperEvent) => {
      const store = useSuperwhisperStore.getState();
      switch (event.type) {
        case "arm-updated":
          receiveSuperwhisperArm(event.arm);
          notifySuperwhisperArmWaiting(event.arm, router);
          break;
        case "arm-ended":
          store.removeArm(event.arm.armId, event.arm.state);
          notifySuperwhisperArmEnded(event.arm, router);
          break;
        case "delivery-ready":
          deliver(bridge, event.delivery);
          break;
      }
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes with the desktop recorder independently of the open route.
  useEffect(() => {
    const bridge = getDesktopSuperwhisperBridge();
    const store = useSuperwhisperStore.getState();
    store.reset();
    if (bridge === null) return;

    let active = true;
    // What an earlier run left unfinished, until the desktop says which of it is still going on.
    let earlier = Object.keys(readCaptureRecords());
    const readsFailed = (error: unknown) => {
      if (active) console.warn("Could not read Superwhisper status or recordings.", error);
    };
    const unsubscribe = bridge.onEvent((event) => {
      if (active) handleEvent(bridge, event);
    });
    const unsubscribeDrafts = useComposerDraftStore.subscribe((next, previous) => {
      if (!useComposerDraftStore.persist.hasHydrated()) return;
      if (next.draftsByThreadKey !== previous.draftsByThreadKey) {
        for (const [key, prevDraft] of Object.entries(previous.draftsByThreadKey)) {
          if (!prevDraft?.prompt) continue;
          if (next.draftsByThreadKey[key]?.prompt) continue;
          const promoted =
            next.promotedDraftRedirects[key] ??
            next.promotedRetainedDrafts[key] ??
            next.draftThreadsByThreadKey[key]?.promotedTo;
          if (promoted) {
            const promotedKey = `${promoted.environmentId}:${promoted.threadId}`;
            if (next.draftsByThreadKey[promotedKey]?.prompt) {
              migrateComposerCursor(`draft:${key}`, promoted);
              continue;
            }
          }
          const isDraftKey = key in previous.draftThreadsByThreadKey || !key.includes(":");
          clearComposerCursor(isDraftKey ? `draft:${key}` : `thread:${key}`);
        }
      }
      if (next.draftThreadsByThreadKey === previous.draftThreadsByThreadKey) {
        return;
      }
      const { armsById, pendingByTarget } = useSuperwhisperStore.getState();
      const discarded = (draftId: string) => {
        const session = previous.draftThreadsByThreadKey[draftId];
        return (
          session &&
          !session.promotedTo &&
          !next.draftThreadsByThreadKey[draftId] &&
          !next.promotedDraftRedirects[draftId] &&
          !next.promotedRetainedDrafts[draftId]
        );
      };
      for (const [key, pending] of Object.entries(pendingByTarget)) {
        if (
          pending.phase === "starting" &&
          key.startsWith("draft:") &&
          discarded(key.slice("draft:".length))
        ) {
          store.setPending(key, { ...pending, phase: "cancel-requested" });
        }
      }
      for (const arm of Object.values(armsById)) {
        if (
          arm.target.kind === "draft" &&
          arm.state !== "delivering" &&
          discarded(arm.target.draftId)
        ) {
          void cancelSuperwhisperArm(arm.armId);
        }
      }
    });
    const reconcile = () => {
      void store
        .refreshStatus(bridge, () => active)
        .then((applied) => {
          if (!applied) return;
          notifyLostSuperwhisperCaptures(earlier, router);
          earlier = [];
        })
        .catch(readsFailed);
      void bridge
        .listPendingDeliveries()
        .then((deliveries) => {
          if (active) for (const delivery of deliveries) deliver(bridge, delivery);
        })
        .catch(readsFailed);
    };
    useSuperwhisperStore.setState({ reconcile });
    const stopRelay = startQuestionCaptureLeader(router);
    const stopTyping = trackTyping();
    reconcile();
    const unsubscribeReturn = subscribeDocumentReturn(reconcile);
    return () => {
      active = false;
      useSuperwhisperStore.setState({ reconcile: null });
      unsubscribe();
      stopRelay();
      stopTyping();
      unsubscribeDrafts();
      unsubscribeReturn();
    };
  }, [router]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Periodically reconciles pending deliveries if a delivery-ready IPC event was missed while focused.
  useEffect(() => {
    if (!hasDeliveringArm) return;
    const intervalId = window.setInterval(() => {
      useSuperwhisperStore.getState().reconcile?.();
    }, DELIVERING_RECONCILE_INTERVAL_MS);
    return () => {
      window.clearInterval(intervalId);
    };
  }, [hasDeliveringArm]);

  return null;
}
