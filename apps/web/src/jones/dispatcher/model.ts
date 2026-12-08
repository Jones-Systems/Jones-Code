import { dispatcherSlotFailure } from "@t3tools/client-runtime/jones/dispatcher";
import { msg, type Msg } from "gt-react";
import { EnvironmentId, type DispatcherSlotState } from "@t3tools/contracts";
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
  const ids = [
    ...new Set([
      ...preference,
      ...(primary ? [primary] : []),
      ...hosts.map((host) => host.environmentId),
    ]),
  ];
  const byId = new Map(hosts.map((host) => [host.environmentId, host]));
  return ids.map(
    (id) =>
      byId.get(EnvironmentId.make(id)) ?? {
        environmentId: EnvironmentId.make(id),
        label: id,
        available: false,
        canRotate: false,
        readiness: "not_connected",
      },
  );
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
      return {
        tone: "issue",
        label:
          failure === "needs_checkout"
            ? msg`Needs checkout`
            : failure === "run_failed"
              ? msg`Failure`
              : msg`Needs reset`,
      };
    }
    default:
      return { tone: "unavailable", label: msg`Unavailable` };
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
