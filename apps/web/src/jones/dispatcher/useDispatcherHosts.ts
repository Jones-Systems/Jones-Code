import { useAtomValue } from "@effect/atom-react";
import { createLiveEnvironmentRpcSubscriptionAtomFamily } from "@t3tools/client-runtime/jones/live-subscription";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  DISPATCHER_SLOT_VERSION,
  DISPATCHER_FAILOVER_SYNC_VERSION,
} from "@t3tools/contracts/jones/dispatcher";
import {
  dispatcherHostReadiness,
  observeDispatcherSlot,
} from "@t3tools/shared/dispatcherFailoverOrder";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { readEnvironment, useEnvironments } from "../../state/environments";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import type { DispatcherHost } from "./model";

const subscribe = createLiveEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "web:dispatcher-slot",
  tag: "jones.dispatcher.subscribe",
  idleTtlMs: 0,
});
const subscriptions = environmentAtomList("web-dispatcher-slots", (environmentId) =>
  subscribe({ environmentId, input: {} }),
);
const syncGenerations = environmentAtomList("web-dispatcher-sync-generations", (environmentId) =>
  environmentCatalog.sessionGenerationAtom(environmentId),
);
const rotate = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:rotate-dispatcher",
  tag: "jones.dispatcher.rotate",
});

export function useDispatcherHosts(onlyEnvironment?: EnvironmentId | null) {
  const { environments: configured, isReady } = useEnvironments();
  const environments =
    onlyEnvironment === undefined
      ? configured
      : configured.filter(({ environmentId }) => environmentId === onlyEnvironment);
  const readable = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const operable = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const subscribed = environments
    .filter(
      ({ environmentId, connection, serverConfig, entry }) =>
        entry.enabled &&
        connection.phase === "connected" &&
        serverConfig?.environment.capabilities.dispatcherSlotVersion === DISPATCHER_SLOT_VERSION &&
        readable.has(environmentId),
    )
    .map(({ environmentId }) => environmentId);
  const syncIds = environments
    .filter(
      ({ environmentId, entry, connection, serverConfig }) =>
        entry.enabled &&
        connection.phase === "connected" &&
        readable.has(environmentId) &&
        serverConfig?.environment.capabilities.dispatcherFailoverSyncVersion ===
          DISPATCHER_FAILOVER_SYNC_VERSION,
    )
    .map(({ environmentId }) => environmentId);
  const generations = useAtomValue(syncGenerations(environmentIdsKey(syncIds)));
  const generationById = new Map(syncIds.map((id, index) => [id, generations[index]]));
  const slots = useAtomValue(subscriptions(environmentIdsKey(subscribed)));
  const byId = new Map(subscribed.map((id, index) => [id, slots[index]]));
  const hosts: readonly DispatcherHost[] = environments.map(
    ({ environmentId, displayLabel, connection, serverConfig, entry }) => {
      const observation = observeDispatcherSlot(byId.get(environmentId));
      const { slot } = observation;
      const canRotate = operable.has(environmentId);
      return {
        environmentId,
        label: displayLabel,
        available: byId.has(environmentId),
        canRotate,
        syncGeneration: generationById.get(environmentId),
        readiness: dispatcherHostReadiness({
          isEnabled: entry.enabled,
          connected: connection.phase === "connected",
          canRead: readable.has(environmentId),
          canOperate: canRotate,
          supported: serverConfig
            ? serverConfig.environment.capabilities.dispatcherSlotVersion ===
              DISPATCHER_SLOT_VERSION
            : undefined,
          slot,
          subscriptionFailed: observation.failed,
        }),
        pending: connection.phase === "connected" && (!serverConfig || observation.pending),
        slot,
      };
    },
  );
  return { hosts, isReady };
}

export function useDispatcherHostForThread(ref: ScopedThreadRef | null) {
  const { hosts } = useDispatcherHosts(ref?.environmentId ?? null);
  const host = hosts[0];
  return {
    host: host?.slot?.binding?.threadId === ref?.threadId ? host : undefined,
    pending: host?.pending === true,
  };
}

export function readObservedDispatcherSlot(environmentId: EnvironmentId) {
  return observeDispatcherSlot(appAtomRegistry.get(subscribe({ environmentId, input: {} }))).slot;
}

/** Restarts a failed slot subscription; a live subscription is left alone. */
export function retryDispatcherSlot(environmentId: EnvironmentId) {
  const atom = subscribe({ environmentId, input: {} });
  if (observeDispatcherSlot(appAtomRegistry.get(atom)).failed) appAtomRegistry.refresh(atom);
}

export function useRotateDispatcher() {
  const run = useAtomCommand(rotate, { reportFailure: false });
  return async (target: Parameters<typeof run>[0]) => {
    const environment = readEnvironment(target.environmentId);
    if (
      environment?.connection.phase !== "connected" ||
      environment.serverConfig?.environment.capabilities.dispatcherSlotVersion !==
        DISPATCHER_SLOT_VERSION ||
      !readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)
    ) {
      return { kind: "unavailable" } as const;
    }
    return { kind: "result", result: await run(target) } as const;
  };
}
