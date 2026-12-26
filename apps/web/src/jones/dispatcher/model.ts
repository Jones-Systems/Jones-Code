import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { dispatcherSlotFailure } from "@t3tools/client-runtime/jones/dispatcher";
import { msg, type Msg } from "gt-react";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DispatcherHeldRequest,
  DispatcherSlotState,
} from "@t3tools/contracts/jones/dispatcher";
import {
  dispatcherHostReadiness,
  type DispatcherHostReadiness,
} from "@t3tools/shared/dispatcherFailoverOrder";

export interface DispatcherHost {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly available: boolean;
  readonly canRotate: boolean;
  readonly pending?: boolean;
  readonly syncGeneration?: number | undefined;
  readonly readiness?: DispatcherHostReadiness;
  readonly slot?: DispatcherSlotState | undefined;
}

export function orderDispatcherHosts(
  hosts: readonly DispatcherHost[],
  primary: EnvironmentId | null,
  preference: readonly string[],
): readonly DispatcherHost[] {
  const byId = new Map(hosts.map((host) => [host.environmentId, host]));
  const ids = new Set([...preference, ...(primary ? [primary] : []), ...byId.keys()]);
  return Array.from(ids, (id) => {
    const environmentId = EnvironmentId.make(id);
    return (
      byId.get(environmentId) ?? {
        environmentId,
        label: id,
        available: false,
        canRotate: false,
        readiness: "not_connected",
      }
    );
  });
}

type UsableDispatcherHost = DispatcherHost & { readonly slot: DispatcherSlotState };

export interface DispatcherSelection {
  readonly host: UsableDispatcherHost | undefined;
  /** A higher-priority host still awaiting its first slot; failover holds for it. */
  readonly awaiting: DispatcherHost | undefined;
}

const usable = (host: DispatcherHost): host is UsableDispatcherHost =>
  host.available && host.slot !== undefined;

/** Connected, supported and operable, with its first slot frame still in flight. */
const awaitingFirstSlot = (host: DispatcherHost) =>
  host.available && host.canRotate && host.slot === undefined && host.readiness === "loading";

/**
 * An explicit inspection wins while that host is usable. Otherwise the first healthy host
 * in failover order wins, but a higher-priority host that is still connecting holds the
 * selection instead of letting a lower host win and flip back once it answers. A host
 * that fails, disconnects or reports a broken slot releases the hold.
 */
export function resolveDispatcherSelection(
  ordered: readonly DispatcherHost[],
  inspection: EnvironmentId | null,
): DispatcherSelection {
  const inspected = ordered.find(
    (host): host is UsableDispatcherHost => host.environmentId === inspection && usable(host),
  );
  if (inspected) return { host: inspected, awaiting: undefined };
  let fallback: UsableDispatcherHost | undefined;
  for (const host of ordered) {
    if (awaitingFirstSlot(host)) return { host: undefined, awaiting: host };
    if (!usable(host)) continue;
    if (
      host.canRotate &&
      host.slot.binding &&
      (host.slot.status === "ready" || host.slot.status === "routing")
    ) {
      return { host, awaiting: undefined };
    }
    fallback ??= host;
  }
  return { host: fallback, awaiting: undefined };
}

export function selectDispatcherHost(
  ordered: readonly DispatcherHost[],
  inspection: EnvironmentId | null,
): UsableDispatcherHost | undefined {
  return resolveDispatcherSelection(ordered, inspection).host;
}

export function dispatcherPresentation(
  slot: DispatcherSlotState | undefined,
  awaiting = false,
): {
  tone: "ready" | "routing" | "issue" | "unavailable";
  label: string | Msg | null;
} {
  if (!slot && awaiting) return { tone: "unavailable", label: msg`Checking…` };
  switch (slot?.status) {
    case "ready":
      return { tone: "ready", label: null };
    case "routing":
      return { tone: "routing", label: msg`Routing…` };
    case "unbound":
      return { tone: "issue", label: msg`Set up` };
    case "needs_reset": {
      const failure = dispatcherSlotFailure(slot);
      if (failure === "run_failed")
        return {
          tone: "issue",
          label: slot.recovery?.state === "recovering" ? msg`Recovering…` : msg`Failure`,
        };
      return { tone: "issue", label: readinessText[failure ?? "needs_reset"] };
    }
    default:
      return { tone: "unavailable", label: msg`Unavailable` };
  }
}

/** Why a failed request was left for its owner instead of being sent to the new Dispatcher. */
export function heldRequestReason(request: DispatcherHeldRequest): string | Msg {
  switch (request.reason) {
    case "may_have_acted":
      return msg`It may have done some of the work before it failed.`;
    case "expired":
      return msg`It failed more than a day before the Dispatcher recovered.`;
    case "unsupported":
      return msg`It belongs to that conversation and cannot be moved.`;
    case "delivery_failed":
      return msg`The new Dispatcher could not receive it.`;
    default:
      return msg`Check it before sending it again.`;
  }
}

const readinessText = {
  ready: msg`Ready`,
  routing: msg`Routing`,
  not_connected: msg`Not connected on this device`,
  disabled: msg`Disabled`,
  offline: msg`Offline`,
  missing_permissions: msg`Missing permissions`,
  needs_setup: msg`Needs setup`,
  needs_checkout: msg`Needs checkout`,
  needs_reset: msg`Needs reset`,
  loading: msg`Checking dispatcher`,
  failed: msg`Subscription failed`,
  unsupported: msg`Dispatcher slots unavailable`,
} satisfies Record<DispatcherHostReadiness, string | Msg>;

export function dispatcherReadinessLabel(host: DispatcherHost): string | Msg {
  return readinessText[
    host.readiness ??
      dispatcherHostReadiness({
        isEnabled: true,
        connected: host.available,
        canRead: host.available,
        canOperate: host.canRotate,
        supported: undefined,
        slot: host.slot,
      })
  ];
}

/** Collects scoped keys for every thread currently bound to any host's primary Dispatcher slot. */
export function collectBoundDispatcherThreadKeys(
  hosts: readonly DispatcherHost[],
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const host of hosts) {
    const threadId = host.slot?.binding?.threadId;
    if (threadId !== undefined) {
      keys.add(scopedThreadKey(scopeThreadRef(host.environmentId, threadId)));
    }
  }
  return keys;
}

export function filterOutBoundDispatcherThreads<
  T extends { readonly environmentId: EnvironmentId; readonly id: ThreadId },
>(threads: readonly T[], boundKeys: ReadonlySet<string>): readonly T[] {
  if (boundKeys.size === 0) return threads;
  return threads.filter(
    (thread) => !boundKeys.has(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))),
  );
}

export function resolveDispatcherBackingThreadTitle(
  host: DispatcherHost,
  threadTitleByKey?: ReadonlyMap<string, string> | undefined,
): string | null {
  const fromSlot = host.slot?.binding?.threadTitle?.trim();
  if (fromSlot) return fromSlot;
  const threadId = host.slot?.binding?.threadId;
  if (threadId === undefined) return null;
  const fromStore = threadTitleByKey
    ?.get(scopedThreadKey(scopeThreadRef(host.environmentId, threadId)))
    ?.trim();
  return fromStore || null;
}
