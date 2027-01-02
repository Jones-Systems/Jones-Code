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
const registryListeners = new Set<() => void>();
const probeListeners = new Set<() => void>();
let registryRevision = 0;
const subscribeRegistry = (listener: () => void) => {
  registryListeners.add(listener);
  return () => {
    registryListeners.delete(listener);
  };
};
export const subscribeReviewCapabilitiesProbe = (listener: () => void) => {
  probeListeners.add(listener);
  return () => {
    probeListeners.delete(listener);
  };
};
const getRegistryRevision = () => registryRevision;
const publishRegistry = () => {
  ++registryRevision;
  for (const listener of registryListeners) listener();
};
const publishProbe = () => {
  for (const listener of probeListeners) listener();
};
/** Installation is observable: legacy consumers switch only after capability discovery. */
export function installReviewClient(receiver: EnvironmentId, client: ReviewClient) {
  if (controllers.has(receiver))
    throw new Error("Review client already registered for this receiver");
  const controller = createReviewController(client);
  controller.setAttentionPersistence(receiverAttention(receiver));
  controllers.set(receiver, controller);
  const probeCleared = capabilityProbes.delete(receiver);
  unsupportedReceivers.delete(receiver);
  publishRegistry();
  if (probeCleared) publishProbe();
}
export const retainedReviewControllerFor = (receiver: EnvironmentId) =>
  controllers.get(receiver) ?? null;
export const reviewControllerFor = (receiver: EnvironmentId) =>
  unsupportedReceivers.get(receiver) === "legacy" ? null : retainedReviewControllerFor(receiver);
export const reviewSupportKnownMissing = (receiver: EnvironmentId) =>
  unsupportedReceivers.has(receiver);
export const useReviewSupportKnownMissing = (receiver: EnvironmentId) =>
  useSyncExternalStore(
    subscribeRegistry,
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
    subscribeReviewCapabilitiesProbe,
    () => reviewCapabilitiesProbeState(receiver),
    () => null,
  );
export function setReviewCapabilitiesProbeState(
  receiver: EnvironmentId,
  state: ReviewCapabilitiesProbeState,
) {
  if (state === null) {
    if (capabilityProbes.delete(receiver)) publishProbe();
    return;
  }
  if (capabilityProbes.get(receiver) !== state) {
    capabilityProbes.set(receiver, state);
    publishProbe();
  }
}
export const reviewCapabilitiesRetry = (receiver: EnvironmentId) =>
  capabilityRetries.get(receiver) ?? 0;
export const useReviewCapabilitiesRetry = (receiver: EnvironmentId) =>
  useSyncExternalStore(
    subscribeReviewCapabilitiesProbe,
    () => reviewCapabilitiesRetry(receiver),
    () => 0,
  );
export function retryReviewCapabilities(receiver: EnvironmentId) {
  capabilityRetries.set(receiver, (capabilityRetries.get(receiver) ?? 0) + 1);
  publishProbe();
}

export function restoreReviewSupport(receiver: EnvironmentId) {
  const restored = unsupportedReceivers.delete(receiver);
  const probeCleared = capabilityProbes.delete(receiver);
  if (restored) publishRegistry();
  if (probeCleared) publishProbe();
}

export function fallBackToLegacyReview(receiver: EnvironmentId): boolean {
  const probeCleared = capabilityProbes.delete(receiver);
  const controller = reviewControllerFor(receiver);
  if (!controller) {
    const marked = unsupportedReceivers.get(receiver) !== "legacy";
    if (marked) unsupportedReceivers.set(receiver, "legacy");
    if (marked) publishRegistry();
    if (probeCleared) publishProbe();
    return false;
  }
  const { pending, uncertain, policyBarrier } = controller.getSnapshot();
  // Retain the protocol and its readback controls while an effect is unsettled.
  if (pending.size || uncertain.size || policyBarrier) {
    const held = unsupportedReceivers.get(receiver) !== "held";
    if (held) unsupportedReceivers.set(receiver, "held");
    if (held) publishRegistry();
    if (probeCleared) publishProbe();
    return false;
  }
  controller.invalidateConnection();
  unsupportedReceivers.set(receiver, "legacy");
  publishRegistry();
  if (probeCleared) publishProbe();
  return true;
}
export const useReviewRegistry = () =>
  useSyncExternalStore(subscribeRegistry, getRegistryRevision, getRegistryRevision);
export const useReviewController = (receiver: EnvironmentId) =>
  useSyncExternalStore(
    subscribeRegistry,
    () => reviewControllerFor(receiver),
    () => null,
  );
/** The revision is an explicit dependency for compiler-memoized collection readers. */
export const reviewControllersFor = (receivers: readonly EnvironmentId[], _revision: number) =>
  receivers.map(reviewControllerFor);
