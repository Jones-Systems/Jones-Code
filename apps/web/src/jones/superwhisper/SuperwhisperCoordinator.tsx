import { useRouter } from "@tanstack/react-router";
import type {
  DesktopSuperwhisperBridge,
  SuperwhisperDeliveryPayload,
  SuperwhisperEvent,
} from "@t3tools/contracts/jones/superwhisper";
import { useEffect, useEffectEvent } from "react";
import { useComposerDraftStore } from "../../composerDraftStore";
import { subscribeDocumentReturn } from "../../lib/documentActivity";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { usePendingTurn } from "../pendingSends/usePendingTurn";
import { cancelSuperwhisperArm, receiveSuperwhisperArm } from "./armSuperwhisperTarget";
import { readCaptureRecords } from "./captureRecords";
import { clearComposerCursor, migrateComposerCursor } from "./composerCursor";
import { dispatchSuperwhisperTranscript } from "./dispatchSuperwhisperTranscript";
import { trackTyping } from "./finishQuestionFill";
import { lossReportingEnvironmentsAtom, reportSuperwhisperLosses } from "./superwhisperLosses";
import {
  notifyLostSuperwhisperCaptures,
  notifySuperwhisperArmEnded,
  notifySuperwhisperArmWaiting,
} from "./superwhisperPresentation";
import { getDesktopSuperwhisperBridge, useSuperwhisperStore } from "./superwhisperStore";

const RECONCILE_MS = 3_000;
const MAX_RECONCILE_MS = 15_000;

export function SuperwhisperCoordinator() {
  const router = useRouter();
  const sendTurn = usePendingTurn();
  const respondToUserInput = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  /** Changes with every step of a capture, and is empty once none is left. */
  const captureProgress = useSuperwhisperStore((state) =>
    Object.values(state.armsById)
      .map((arm) => `${arm.armId}:${arm.state}`)
      .join(),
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
          void reportSuperwhisperLosses(bridge);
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
          if (earlier.length > 0) void reportSuperwhisperLosses(bridge);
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
    const stopTyping = trackTyping();
    reconcile();
    const unsubscribeReturn = subscribeDocumentReturn(() => {
      reconcile();
      void reportSuperwhisperLosses(bridge);
    });
    // A connection coming back is when losses kept on this computer can reach the server they are for.
    const unsubscribeConnections = appAtomRegistry.subscribe(
      lossReportingEnvironmentsAtom,
      (environments) => {
        if (environments !== "") void reportSuperwhisperLosses(bridge);
      },
      { immediate: true },
    );
    return () => {
      active = false;
      unsubscribeConnections();
      useSuperwhisperStore.setState({ reconcile: null });
      unsubscribe();
      stopTyping();
      unsubscribeDrafts();
      unsubscribeReturn();
    };
  }, [router]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Any desktop event can be missed while the window stays focused, so this asks again until no capture is left, less often while nothing changes.
  useEffect(() => {
    if (captureProgress === "") return;
    let delayMs = RECONCILE_MS;
    let timeoutId: number;
    const schedule = () => {
      timeoutId = window.setTimeout(() => {
        useSuperwhisperStore.getState().reconcile?.();
        delayMs = Math.min(delayMs * 2, MAX_RECONCILE_MS);
        schedule();
      }, delayMs);
    };
    schedule();
    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [captureProgress]);

  return null;
}
