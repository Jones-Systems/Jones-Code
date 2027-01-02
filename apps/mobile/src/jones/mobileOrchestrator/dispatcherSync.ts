import { useAtomValue } from "@effect/atom-react";
import { createLiveEnvironmentRpcSubscriptionAtomFamily } from "@t3tools/client-runtime/jones/live-subscription";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  DISPATCHER_SLOT_VERSION,
  DISPATCHER_FAILOVER_SYNC_VERSION,
} from "@t3tools/contracts/jones/dispatcher";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import {
  dispatcherHostReadiness,
  observeDispatcherSlot,
  sameDispatcherFailoverOrder,
  startDispatcherFailoverReconciliation,
  syncDispatcherFailoverOrder,
} from "@t3tools/shared/dispatcherFailoverOrder";
import { useEffect, useEffectEvent, useMemo } from "react";
import { AppState, type AppStateStatus } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { scopedThreadKey } from "../../lib/scopedEntities";
import type { Preferences } from "../../persistence/mobile-preferences";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentServerConfigsAtom } from "../../state/server";
import { useEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import type { WorkspaceEnvironment } from "../../state/workspaceModel";
import {
  dispatcherHostOrder,
  resolveDispatcherHost,
  type DispatcherHost,
} from "./dispatcherFailover";
import {
  collectDispatcherSlotThreadIds,
  isActiveBoundDispatcherThread,
  resolveDispatcherHistorySessions,
  type DispatcherHistorySession,
} from "./dispatcherHistory";

const subscribe = createLiveEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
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

const getFailoverOrder = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mobile:get-dispatcher-failover-order",
  tag: "jones.dispatcher.getFailoverOrder",
});
const setFailoverOrder = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mobile:set-dispatcher-failover-order",
  tag: "jones.dispatcher.setFailoverOrder",
});
const quiet = { reportFailure: false, reportDefect: false } as const;

const dispatcherSlotsEnabledAtom = Atom.make((get) => {
  const saved = get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(saved) && saved.value.manualThreadOverride === undefined;
});

export function dispatcherSlotsEnabled() {
  return appAtomRegistry.get(dispatcherSlotsEnabledAtom);
}

const dispatcherSlotObservationAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    get(dispatcherSlotsEnabledAtom)
      ? observeDispatcherSlot(get(subscribe({ environmentId, input: {} })))
      : undefined,
  ).pipe(Atom.setIdleTTL(0)),
);

export const observedDispatcherSlotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => get(dispatcherSlotObservationAtom(environmentId))?.slot).pipe(
    Atom.setIdleTTL(0),
  ),
);

/**
 * Primitive bound Dispatcher thread ID for an environment. Isolates Home thread-list
 * filtering from `ready <-> routing` status flips that keep the same binding.
 */
export const boundDispatcherThreadIdAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get): ThreadId | undefined =>
      get(dispatcherSlotObservationAtom(environmentId))?.slot?.binding?.threadId,
  ).pipe(Atom.setIdleTTL(0)),
);

/**
 * Primitive signature of every Dispatcher thread ID (active binding, retired `history`, and
 * `previousThreadId`) for an environment. Isolates list filtering from `ready <-> routing`
 * status flips while keeping retired Dispatcher threads out of ordinary lists.
 */
export const dispatcherHiddenThreadIdsSignatureAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): string => {
    const ids = collectDispatcherSlotThreadIds(
      get(dispatcherSlotObservationAtom(environmentId))?.slot,
    );
    if (ids.length === 0) return "";
    const ordered = ids.length > 1 ? [...ids].sort() : ids;
    return JSON.stringify(ordered);
  }).pipe(Atom.setIdleTTL(0)),
);

const EMPTY_BOUND_DISPATCHER_KEYS: ReadonlySet<string> = new Set();
const EMPTY_DISPATCHER_HISTORY: readonly DispatcherHistorySession[] = [];

export function readObservedDispatcherSlot(environmentId: EnvironmentId) {
  return appAtomRegistry.get(observedDispatcherSlotAtom(environmentId));
}

/** Restarts a failed slot subscription; a live subscription is left alone. */
export function retryDispatcherSlot(environmentId: EnvironmentId) {
  if (!dispatcherSlotsEnabled()) return;
  const atom = subscribe({ environmentId, input: {} });
  if (observeDispatcherSlot(appAtomRegistry.get(atom)).failed) appAtomRegistry.refresh(atom);
}

/** Wakes reconciliation when the app returns to the foreground. */
export function subscribeDispatcherForeground(
  wake: () => void,
  appState: {
    readonly addEventListener: (
      type: "change",
      listener: (state: AppStateStatus) => void,
    ) => { readonly remove: () => void };
  } = AppState,
): () => void {
  const subscription = appState.addEventListener("change", (state) => {
    if (state === "active") wake();
  });
  return () => subscription.remove();
}

export function useBoundDispatcherThreadKeys(
  environments: ReadonlyArray<
    Pick<WorkspaceEnvironment, "environmentId" | "connectionState"> & {
      readonly isEnabled?: boolean;
    }
  >,
): ReadonlySet<string> {
  const readable = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const keysSignatureAtom = useMemo(
    () =>
      Atom.make((get): string => {
        if (!get(dispatcherSlotsEnabledAtom)) return "";
        const configs = get(environmentServerConfigsAtom);
        const keys = new Set<string>();
        for (const { environmentId, connectionState, isEnabled } of environments) {
          if (isEnabled === false || connectionState !== "connected") continue;
          if (!readable.has(environmentId)) continue;
          const config = configs.get(environmentId);
          if (config?.environment.capabilities.dispatcherSlotVersion !== DISPATCHER_SLOT_VERSION) {
            continue;
          }
          const hiddenSignature = get(dispatcherHiddenThreadIdsSignatureAtom(environmentId));
          if (hiddenSignature !== "") {
            for (const threadId of JSON.parse(hiddenSignature) as ThreadId[]) {
              keys.add(scopedThreadKey(environmentId, threadId));
            }
          }
        }
        if (keys.size === 0) return "";
        const ordered = keys.size > 1 ? [...keys].sort() : [...keys];
        return JSON.stringify(ordered);
      }),
    [environments, readable],
  );
  const signature = useAtomValue(keysSignatureAtom);
  return useMemo(
    () =>
      signature === ""
        ? EMPTY_BOUND_DISPATCHER_KEYS
        : new Set<string>(JSON.parse(signature) as string[]),
    [signature],
  );
}

/**
 * Returns the retired Dispatcher sessions for `ref.environmentId` when `ref` is the currently
 * active bound Dispatcher thread on that host. Strictly scoped to `ref.environmentId` and
 * returns a stable empty array for ordinary threads or hosts without history.
 */
export function useActiveDispatcherHistory(
  ref: ScopedThreadRef | null,
  serverConfig: ServerConfig | null,
): readonly DispatcherHistorySession[] {
  const canRead = useEnvironmentScope(ref?.environmentId ?? null, AuthOrchestrationReadScope);
  const environmentId = ref?.environmentId ?? null;
  const threadId = ref?.threadId ?? null;
  const serverSupportsSlots =
    serverConfig === null
      ? undefined
      : serverConfig.environment.capabilities.dispatcherSlotVersion === DISPATCHER_SLOT_VERSION;
  const historySignatureAtom = useMemo(
    () =>
      Atom.make((get): string => {
        if (environmentId === null || threadId === null || !canRead) return "";
        if (!get(dispatcherSlotsEnabledAtom)) return "";
        const supported =
          serverSupportsSlots ??
          get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
            .dispatcherSlotVersion === DISPATCHER_SLOT_VERSION;
        if (!supported) return "";
        const slot = get(observedDispatcherSlotAtom(environmentId));
        if (!isActiveBoundDispatcherThread(slot, threadId)) return "";
        const sessions = resolveDispatcherHistorySessions(
          environmentId,
          slot,
          (historyRef) => get(environmentThreadShells.threadShellAtom(historyRef))?.title,
        );
        return sessions.length === 0 ? "" : JSON.stringify(sessions);
      }),
    [environmentId, threadId, canRead, serverSupportsSlots],
  );
  const signature = useAtomValue(historySignatureAtom);
  return useMemo(
    () =>
      signature === ""
        ? EMPTY_DISPATCHER_HISTORY
        : (JSON.parse(signature) as readonly DispatcherHistorySession[]),
    [signature],
  );
}

export function useDispatcherSlots(
  environments: readonly WorkspaceEnvironment[],
  permitted: ReadonlySet<EnvironmentId>,
  preferences: Preferences | undefined,
) {
  const readable = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const slotsEnabled = preferences !== undefined && preferences.manualThreadOverride === undefined;
  const hostsAtom = useMemo(
    () =>
      Atom.make((get) => {
        const configs = get(environmentServerConfigsAtom);
        return environments.map(({ environmentId, connectionState, isEnabled }) => {
          const config = configs.get(environmentId);
          const supported =
            config &&
            config.environment.capabilities.dispatcherSlotVersion === DISPATCHER_SLOT_VERSION;
          const connected = isEnabled && connectionState === "connected";
          const observation =
            slotsEnabled && connected && supported && readable.has(environmentId)
              ? get(dispatcherSlotObservationAtom(environmentId))
              : undefined;
          const slot = observation?.slot;
          const canRead = readable.has(environmentId);
          const canOperate = permitted.has(environmentId);
          const syncGeneration =
            slotsEnabled &&
            connected &&
            canRead &&
            config?.environment.capabilities.dispatcherFailoverSyncVersion ===
              DISPATCHER_FAILOVER_SYNC_VERSION
              ? get(environmentCatalog.sessionGenerationAtom(environmentId))
              : undefined;
          const legacyReady =
            supported === false &&
            preferences?.mobileOrchestratorTarget?.environmentId === environmentId &&
            connected &&
            canRead &&
            canOperate;
          return {
            environmentId,
            supported,
            reachable: connected && canRead && canOperate,
            slot,
            readiness: legacyReady
              ? "ready"
              : dispatcherHostReadiness({
                  isEnabled,
                  connected,
                  canRead,
                  canOperate,
                  supported,
                  slot,
                  subscriptionFailed: observation?.failed,
                }),
            canOperate,
            syncGeneration,
          } satisfies DispatcherHost & {
            canOperate: boolean;
            syncGeneration: typeof syncGeneration;
          };
        });
      }),
    [
      environments,
      permitted,
      readable,
      slotsEnabled,
      preferences?.mobileOrchestratorTarget?.environmentId,
    ],
  );
  const hosts = useAtomValue(hostsAtom);
  const peers = hosts.filter(({ syncGeneration }) => syncGeneration !== undefined);
  const peersKey = JSON.stringify(
    peers.map(({ environmentId, syncGeneration, canOperate }) => [
      environmentId,
      syncGeneration,
      canOperate,
    ]),
  );
  const cacheKey =
    preferences === undefined
      ? undefined
      : JSON.stringify(preferences.dispatcherFailoverOrder ?? null);
  const readOrder = useAtomCommand(getFailoverOrder, quiet);
  const writeOrder = useAtomCommand(setFailoverOrder, quiet);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const sync = useEffectEvent((signal: AbortSignal) =>
    syncDispatcherFailoverOrder(
      peers.map(({ environmentId, canOperate }) => ({
        read: async () => {
          if (signal.aborted || !dispatcherSlotsEnabled()) return;
          const result = await readOrder({ environmentId, input: {} }, { signal });
          return result._tag === "Success" ? result.value : undefined;
        },
        ...(canOperate
          ? {
              write: async (input) => {
                if (signal.aborted || !dispatcherSlotsEnabled()) return;
                const result = await writeOrder({ environmentId, input }, { signal });
                return result._tag === "Success" ? result.value : undefined;
              },
            }
          : {}),
      })),
      async (update) => {
        if (signal.aborted || !dispatcherSlotsEnabled()) return;
        const preferences = appAtomRegistry.get(mobilePreferencesAtom);
        const current =
          AsyncResult.getOrElse(preferences, () => null)?.dispatcherFailoverOrder ?? null;
        if (sameDispatcherFailoverOrder(current, update(current))) return current;
        const result = await savePreferences({
          optimistic: false,
          transform: (stored) => {
            if (stored.manualThreadOverride || signal.aborted) return {};
            const next = update(stored.dispatcherFailoverOrder ?? null);
            return next ? { dispatcherFailoverOrder: next } : {};
          },
        });
        return result._tag === "Success" && !result.value.manualThreadOverride
          ? (result.value.dispatcherFailoverOrder ?? null)
          : undefined;
      },
      signal,
    ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reconcile the durable cache on connection generation, local edits and foregrounding, retrying transient peer failures.
  useEffect(() => {
    if (cacheKey === undefined || peersKey === "[]") return;
    return startDispatcherFailoverReconciliation(
      (signal) => sync(signal),
      (wake) => subscribeDispatcherForeground(wake),
    );
  }, [peersKey, cacheKey]);

  const legacy = preferences?.mobileOrchestratorTarget;
  const order = dispatcherHostOrder(
    preferences?.dispatcherFailoverOrder?.environmentIds,
    legacy?.environmentId,
    environments.map(({ environmentId }) => environmentId),
  );
  return {
    hosts,
    order,
    ...resolveDispatcherHost(hosts, order, legacy),
  };
}
