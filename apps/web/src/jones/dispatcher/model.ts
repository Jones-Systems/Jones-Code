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

export function selectDispatcherHost(
  ordered: readonly DispatcherHost[],
  inspection: EnvironmentId | null,
): (DispatcherHost & { readonly slot: DispatcherSlotState }) | undefined {
  const usable = (
    host: DispatcherHost,
  ): host is DispatcherHost & { readonly slot: DispatcherSlotState } =>
    host.available && host.slot !== undefined;
  return (
    ordered.find(
      (host): host is DispatcherHost & { readonly slot: DispatcherSlotState } =>
        host.environmentId === inspection && usable(host),
    ) ??
    ordered.find(
      (host): host is DispatcherHost & { readonly slot: DispatcherSlotState } =>
        usable(host) &&
        host.canRotate &&
        !!host.slot.binding &&
        (host.slot.status === "ready" || host.slot.status === "routing"),
    ) ??
    ordered.find(usable)
  );
}

export function dispatcherPresentation(slot: DispatcherSlotState | undefined): {
  tone: "ready" | "routing" | "issue" | "unavailable";
  label: string | Msg | null;
} {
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
