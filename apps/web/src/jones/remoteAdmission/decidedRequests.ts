import {
  bindingKey,
  type Item,
  type ReviewState,
} from "@t3tools/client-runtime/jones/remoteAdmission/controller";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useSyncExternalStore } from "react";
import { decisionIsFinal, decisionNeedsOwner } from "./approvalCard";

/**
 * Requests the owner decided from a card. Kept outside the card, so that a failure reported after
 * the card closed can still raise it again. `closed` means the short outcome was already shown.
 */
interface DecidedRequest {
  readonly item: Item;
  readonly closed: boolean;
}
type Decisions = ReadonlyMap<string, DecidedRequest>;
type Evidence = Pick<ReviewState, "resolvedItems" | "uncertain">;

const none: Decisions = new Map();
const receivers = new Map<EnvironmentId, Decisions>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

function change(receiver: EnvironmentId, apply: (next: Map<string, DecidedRequest>) => void) {
  const next = new Map(receivers.get(receiver));
  apply(next);
  receivers.set(receiver, next);
  for (const listener of listeners) listener();
}

export const useDecisions = (receiver: EnvironmentId) =>
  useSyncExternalStore(subscribe, () => receivers.get(receiver) ?? none);

export const recordDecision = (receiver: EnvironmentId, item: Item) =>
  change(receiver, (next) => next.set(bindingKey(item.record), { item, closed: false }));

/** The owner dismissed this outcome; it does not come back. */
export const forgetDecision = (receiver: EnvironmentId, key: string) =>
  change(receiver, (next) => next.delete(key));

/** Its outcome was shown. It stays known only while a later failure could still be reported. */
export const closeDecision = (receiver: EnvironmentId, key: string, resolved: Item | null) =>
  change(receiver, (next) => {
    const entry = next.get(key);
    if (!entry) return;
    if (decisionIsFinal(resolved)) next.delete(key);
    else next.set(key, { ...entry, closed: true });
  });

export function closeAllDecisions(receiver: EnvironmentId, evidence: Evidence) {
  change(receiver, (next) => {
    for (const [key, entry] of next) {
      const resolved = evidence.resolvedItems[key] ?? null;
      if (decisionIsFinal(resolved) || decisionNeedsOwner(resolved, evidence.uncertain.has(key)))
        next.delete(key);
      else next.set(key, { ...entry, closed: true });
    }
  });
}

/** Decided requests whose outcome is still to be shown, or must stay until dismissed. */
export function lingeringDecisions(
  decisions: Decisions,
  evidence: Evidence,
  incoming: readonly Item[],
): Item[] {
  const undecided = new Set(
    incoming.flatMap((item) => (item.record.status === "held" ? [bindingKey(item.record)] : [])),
  );
  return [...decisions]
    .filter(
      ([key, entry]) =>
        !undecided.has(key) &&
        (!entry.closed ||
          decisionNeedsOwner(evidence.resolvedItems[key] ?? null, evidence.uncertain.has(key))),
    )
    .map(([, entry]) => entry.item);
}
