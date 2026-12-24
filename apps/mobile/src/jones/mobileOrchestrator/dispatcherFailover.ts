import type { DispatcherHostReadiness } from "@t3tools/shared/dispatcherFailoverOrder";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { DispatcherSlotState } from "@t3tools/contracts/jones/dispatcher";

export interface DispatcherHost {
  readonly environmentId: EnvironmentId;
  readonly reachable: boolean;
  readonly readiness?: DispatcherHostReadiness;
  /** Undefined until capability negotiation has completed on this connection. */
  readonly supported: boolean | undefined;
  readonly slot?: DispatcherSlotState | undefined;
}

export function dispatcherHostOrder(
  ordered: readonly string[] | undefined,
  primary: string | undefined,
  known: readonly EnvironmentId[],
): readonly EnvironmentId[] {
  return [...new Set([...(ordered ?? []), ...(primary ? [primary] : []), ...known])].map((id) =>
    EnvironmentId.make(id),
  );
}

export function resolveDispatcherHost(
  hosts: readonly DispatcherHost[],
  order: readonly EnvironmentId[],
  legacy: { readonly environmentId: string; readonly threadId: string } | undefined,
): {
  readonly target: ScopedThreadRef | null;
  readonly setupEnvironmentId: EnvironmentId | null;
  /** A higher-priority host still awaiting its first slot holds failover until it answers. */
  readonly awaitingEnvironmentId: EnvironmentId | null;
} {
  const byId = new Map(hosts.map((host) => [host.environmentId, host]));
  let setupEnvironmentId: EnvironmentId | null = null;
  let legacyTarget: ScopedThreadRef | null = null;
  for (const environmentId of order) {
    const host = byId.get(environmentId);
    if (!host?.reachable) continue;
    if (host.supported === true && !host.slot && host.readiness === "loading") {
      return { target: null, setupEnvironmentId: null, awaitingEnvironmentId: environmentId };
    }
    if (host.supported === true && host.slot) {
      setupEnvironmentId ??= environmentId;
      if (host.slot.binding && (host.slot.status === "ready" || host.slot.status === "routing"))
        return {
          target: { environmentId, threadId: host.slot.binding.threadId },
          setupEnvironmentId,
          awaitingEnvironmentId: null,
        };
    }
    if (host.supported === false && legacy?.environmentId === environmentId) {
      legacyTarget = { environmentId, threadId: ThreadId.make(legacy.threadId) };
    }
  }
  return { target: legacyTarget, setupEnvironmentId, awaitingEnvironmentId: null };
}

/**
 * Why a host cannot take a Dispatcher change yet. A failed slot subscription is reported
 * apart from one still connecting, so the person knows to retry it rather than wait.
 */
export function dispatcherSelectionBlocker(
  host: DispatcherHost | undefined,
): "subscription_failed" | "connecting" | null {
  if (host?.readiness === "failed") return "subscription_failed";
  if (!host?.reachable || host.supported === undefined || (host.supported && !host.slot))
    return "connecting";
  return null;
}
