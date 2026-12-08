import type { JarvisStatusSnapshot } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

type Listener = () => void;

let currentStatus: JarvisStatusSnapshot | null = null;
const listeners = new Set<Listener>();
let bridgeUnsubscribe: (() => void) | null = null;
let subscribedBridge: NonNullable<Window["desktopBridge"]>["jarvisStatus"] | null = null;

function notify() {
  for (const listener of listeners) listener();
}

function setStatus(next: JarvisStatusSnapshot | null) {
  if (
    currentStatus?.availability === next?.availability &&
    currentStatus?.captureState === next?.captureState
  ) {
    return;
  }
  currentStatus = next;
  notify();
}

function getBridge() {
  return typeof window !== "undefined" ? (window.desktopBridge?.jarvisStatus ?? null) : null;
}

function ensureBridgeSubscription() {
  const bridge = getBridge();
  if (bridge === subscribedBridge) return;
  bridgeUnsubscribe?.();
  bridgeUnsubscribe = null;
  subscribedBridge = bridge;
  if (bridge === null) {
    setStatus(null);
    return;
  }
  bridgeUnsubscribe = bridge.onStatusChanged((status) => {
    setStatus(status);
  });
  void bridge
    .getStatus()
    .then((status) => {
      if (subscribedBridge === bridge) setStatus(status);
    })
    .catch(() => {
      if (subscribedBridge === bridge) setStatus(null);
    });
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  ensureBridgeSubscription();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      bridgeUnsubscribe?.();
      bridgeUnsubscribe = null;
      subscribedBridge = null;
    }
  };
}

function getSnapshot(): JarvisStatusSnapshot | null {
  return currentStatus;
}

export function useDesktopJarvisStatus(): JarvisStatusSnapshot | null {
  return useSyncExternalStore(subscribe, getSnapshot, () => null);
}
