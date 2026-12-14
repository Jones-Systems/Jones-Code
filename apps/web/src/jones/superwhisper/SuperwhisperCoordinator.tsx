import { useRouter } from "@tanstack/react-router";
import type {
  DesktopSuperwhisperBridge,
  SuperwhisperDeliveryPayload,
  SuperwhisperEvent,
} from "@t3tools/contracts";
import { useEffect, useEffectEvent } from "react";
import { subscribeDocumentReturn } from "../../lib/documentActivity";
import { usePendingTurn } from "../pendingSends/usePendingTurn";
import { receiveSuperwhisperArm } from "./armSuperwhisperTarget";
import { dispatchSuperwhisperTranscript } from "./dispatchSuperwhisperTranscript";
import { notifySuperwhisperArmEnded } from "./superwhisperPresentation";
import { getDesktopSuperwhisperBridge, useSuperwhisperStore } from "./superwhisperStore";

export function SuperwhisperCoordinator() {
  const router = useRouter();
  const sendTurn = usePendingTurn();
  const deliver = useEffectEvent(
    (bridge: DesktopSuperwhisperBridge, delivery: SuperwhisperDeliveryPayload) => {
      void dispatchSuperwhisperTranscript(delivery, { bridge, router, sendTurn });
    },
  );
  const handleEvent = useEffectEvent(
    (bridge: DesktopSuperwhisperBridge, event: SuperwhisperEvent) => {
      const store = useSuperwhisperStore.getState();
      switch (event.type) {
        case "arm-updated":
          receiveSuperwhisperArm(event.arm);
          break;
        case "arm-ended":
          store.removeArm(event.arm.armId);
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
    const readsFailed = (error: unknown) => {
      if (active) console.warn("Could not read Superwhisper status or recordings.", error);
    };
    const unsubscribe = bridge.onEvent((event) => {
      if (active) handleEvent(bridge, event);
    });
    void bridge
      .getStatus()
      .then((status) => {
        if (active) store.setStatus(status);
      })
      .catch(readsFailed);
    const reconcilePending = () => {
      void bridge
        .listPendingDeliveries()
        .then((deliveries) => {
          if (active) for (const delivery of deliveries) deliver(bridge, delivery);
        })
        .catch(readsFailed);
    };
    reconcilePending();
    const unsubscribeReturn = subscribeDocumentReturn(reconcilePending);
    return () => {
      active = false;
      unsubscribe();
      unsubscribeReturn();
    };
  }, []);
  return null;
}
