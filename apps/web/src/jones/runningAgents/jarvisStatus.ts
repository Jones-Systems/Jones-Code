import {
  sameJarvisStatus,
  type JarvisControlRequest,
  type JarvisControlResult,
  type JarvisStatusSnapshot,
} from "@t3tools/contracts/jones/jarvisStatus";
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
  if (sameJarvisStatus(currentStatus, next)) return;
  currentStatus = next;
  notify();
}

function getBridge() {
  return typeof window !== "undefined" ? (window.desktopBridge?.jarvisStatus ?? null) : null;
}

export function hasDesktopJarvisControl(): boolean {
  return typeof getBridge()?.control === "function";
}

export async function runDesktopJarvisControl(
  request: JarvisControlRequest,
): Promise<JarvisControlResult | null> {
  const bridge = getBridge();
  try {
    const result = await bridge?.control?.(request);
    if (!result) return null;
    if (getBridge() === bridge) setStatus(result.status);
    return result;
  } catch {
    return null;
  }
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
  let receivedBroadcast = false;
  bridgeUnsubscribe = bridge.onStatusChanged((status) => {
    receivedBroadcast = true;
    setStatus(status);
  });
  void bridge
    .getStatus()
    .then((status) => {
      if (subscribedBridge === bridge && !receivedBroadcast) setStatus(status);
    })
    .catch(() => {
      if (subscribedBridge === bridge && !receivedBroadcast) setStatus(null);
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

let dismissedDeliveryId: string | null = null;
const dismissalListeners = new Set<Listener>();

function subscribeToDismissal(listener: Listener) {
  dismissalListeners.add(listener);
  return () => dismissalListeners.delete(listener);
}

export function useDismissedJarvisDeliveryId(): string | null {
  return useSyncExternalStore(
    subscribeToDismissal,
    () => dismissedDeliveryId,
    () => null,
  );
}

export function dismissJarvisDelivery(captureId: string) {
  if (captureId === dismissedDeliveryId) return;
  dismissedDeliveryId = captureId;
  for (const listener of dismissalListeners) listener();
}
