import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationReadScope,
  DISPATCHER_SLOT_VERSION,
  type EnvironmentId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMemo } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { connectionAtomRuntime } from "../../connection/runtime";
import type { Preferences } from "../../persistence/mobile-preferences";
import { environmentServerConfigsAtom } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import type { WorkspaceEnvironment } from "../../state/workspaceModel";
import {
  dispatcherHostOrder,
  resolveDispatcherHost,
  type DispatcherHost,
} from "./dispatcherFailover";

const subscribe = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "mobile:dispatcher-slot",
  tag: "jones.dispatcher.subscribe",
  idleTtlMs: 0,
});
export const bindDispatcher = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mobile:bind-dispatcher",
  tag: "jones.dispatcher.bind",
});
export const rotateDispatcher = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mobile:rotate-dispatcher",
  tag: "jones.dispatcher.rotate",
});

export function readObservedDispatcherSlot(environmentId: EnvironmentId) {
  const state = appAtomRegistry.get(subscribe({ environmentId, input: {} }));
  return AsyncResult.isSuccess(state) && !state.waiting ? state.value : undefined;
}

export function useDispatcherSlots(
  environments: readonly WorkspaceEnvironment[],
  permitted: ReadonlySet<EnvironmentId>,
  preferences: Preferences | undefined,
) {
  const readable = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const hostsAtom = useMemo(
    () =>
      Atom.make((get): readonly DispatcherHost[] => {
        const configs = get(environmentServerConfigsAtom);
        return environments.map(({ environmentId, connectionState, isEnabled }) => {
          const config = configs.get(environmentId);
          const supported =
            config &&
            config.environment.capabilities.dispatcherSlotVersion === DISPATCHER_SLOT_VERSION;
          const connected = isEnabled && connectionState === "connected";
          const state =
            connected && supported && readable.has(environmentId)
              ? get(subscribe({ environmentId, input: {} }))
              : undefined;
          return {
            environmentId,
            supported,
            reachable: connected && permitted.has(environmentId),
            slot: state && AsyncResult.isSuccess(state) && !state.waiting ? state.value : undefined,
          };
        });
      }),
    [environments, permitted, readable],
  );
  const hosts = useAtomValue(hostsAtom);
  const legacy = preferences?.mobileOrchestratorTarget;
  const order = dispatcherHostOrder(
    preferences?.failoverEnvironmentIds,
    legacy?.environmentId,
    environments.map(({ environmentId }) => environmentId),
  );
  return {
    hosts,
    order,
    ...resolveDispatcherHost(hosts, order, legacy),
  };
}
