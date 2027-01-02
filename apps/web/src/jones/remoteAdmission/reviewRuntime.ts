import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  createReviewController,
  type ReviewClient,
} from "@t3tools/client-runtime/jones/remoteAdmission/controller";
import { useSyncExternalStore } from "react";
import { receiverAttention } from "./attentionPersistence";

export type ReviewCapabilitiesProbeState = "pending" | "failed" | null;

const controllers = new Map<EnvironmentId, ReturnType<typeof createReviewController>>();
const unsupportedReceivers = new Map<EnvironmentId, "held" | "legacy">();
const capabilityProbes = new Map<EnvironmentId, Exclude<ReviewCapabilitiesProbeState, null>>();
const capabilityRetries = new Map<EnvironmentId, number>();
const listeners = new Set<() => void>();
let revision = 0;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const getRevision = () => revision;
const publish = () => {
  ++revision;
  for (const listener of listeners) listener();
};
/** Installation is observable: legacy consumers switch only after capability discovery. */
export function installReviewClient(receiver: EnvironmentId, client: ReviewClient) {
  if (controllers.has(receiver))
    throw new Error("Review client already registered for this receiver");
  const controller = createReviewController(client);
  controller.setAttentionPersistence(receiverAttention(receiver));
  controllers.set(receiver, controller);
  capabilityProbes.delete(receiver);
  unsupportedReceivers.delete(receiver);
  publish();
}
export const retainedReviewControllerFor = (receiver: EnvironmentId) =>
  controllers.get(receiver) ?? null;
export const reviewControllerFor = (receiver: EnvironmentId) =>
  unsupportedReceivers.get(receiver) === "legacy" ? null : retainedReviewControllerFor(receiver);
export const reviewSupportKnownMissing = (receiver: EnvironmentId) =>
  unsupportedReceivers.has(receiver);
export const useReviewSupportKnownMissing = (receiver: EnvironmentId) =>
  useSyncExternalStore(
    subscribe,
    () => reviewSupportKnownMissing(receiver),
    () => false,
  );
export const reviewCapabilitiesProbeState = (
  receiver: EnvironmentId,
): ReviewCapabilitiesProbeState => capabilityProbes.get(receiver) ?? null;
export const useReviewCapabilitiesProbeState = (
  receiver: EnvironmentId,
): ReviewCapabilitiesProbeState =>
  useSyncExternalStore(
    subscribe,
    () => reviewCapabilitiesProbeState(receiver),
    () => null,
  );
export function setReviewCapabilitiesProbeState(
  receiver: EnvironmentId,
  state: ReviewCapabilitiesProbeState,
) {
  if (state === null) {
    if (capabilityProbes.delete(receiver)) publish();
    return;
  }
  if (capabilityProbes.get(receiver) !== state) {
    capabilityProbes.set(receiver, state);
    publish();
  }
}
export const reviewCapabilitiesRetry = (receiver: EnvironmentId) =>
  capabilityRetries.get(receiver) ?? 0;
export const useReviewCapabilitiesRetry = (receiver: EnvironmentId) =>
  useSyncExternalStore(
    subscribe,
    () => reviewCapabilitiesRetry(receiver),
    () => 0,
  );
export function retryReviewCapabilities(receiver: EnvironmentId) {
  capabilityRetries.set(receiver, (capabilityRetries.get(receiver) ?? 0) + 1);
  publish();
}

export function restoreReviewSupport(receiver: EnvironmentId) {
  const restored = unsupportedReceivers.delete(receiver);
  const cleared = capabilityProbes.delete(receiver);
  if (restored || cleared) publish();
}

export function fallBackToLegacyReview(receiver: EnvironmentId): boolean {
  const probeCleared = capabilityProbes.delete(receiver);
  const controller = reviewControllerFor(receiver);
  if (!controller) {
    const marked = unsupportedReceivers.get(receiver) !== "legacy";
    if (marked) unsupportedReceivers.set(receiver, "legacy");
    if (probeCleared || marked) publish();
    return false;
  }
  const { pending, uncertain, policyBarrier } = controller.getSnapshot();
  // Retain the protocol and its readback controls while an effect is unsettled.
  if (pending.size || uncertain.size || policyBarrier) {
    const held = unsupportedReceivers.get(receiver) !== "held";
    if (held) unsupportedReceivers.set(receiver, "held");
    if (probeCleared || held) publish();
    return false;
  }
  controller.invalidateConnection();
  unsupportedReceivers.set(receiver, "legacy");
  publish();
  return true;
}
export const useReviewRegistry = () => useSyncExternalStore(subscribe, getRevision, getRevision);
export const useReviewController = (receiver: EnvironmentId) =>
  useSyncExternalStore(
    subscribe,
    () => reviewControllerFor(receiver),
    () => null,
  );
/** The revision is an explicit dependency for compiler-memoized collection readers. */
export const reviewControllersFor = (receivers: readonly EnvironmentId[], _revision: number) =>
  receivers.map(reviewControllerFor);
