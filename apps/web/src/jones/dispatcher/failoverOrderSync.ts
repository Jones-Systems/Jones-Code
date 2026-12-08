import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { DispatcherFailoverOrder, EnvironmentId } from "@t3tools/contracts";
import {
  editDispatcherFailoverOrder,
  migrateDispatcherFailoverOrder,
  rebaseUnobservedDispatcherEdit,
  sameDispatcherFailoverOrder,
  startDispatcherFailoverReconciliation,
  syncDispatcherFailoverOrder,
} from "@t3tools/shared/dispatcherFailoverOrder";
import * as Schema from "effect/Schema";
import { useEffect, useEffectEvent, useRef } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import {
  readLocalStorageValue,
  useLocalStorage,
  writeLocalStorageValue,
} from "../../hooks/useLocalStorage";
import { useAtomCommand } from "../../state/use-atom-command";
import type { DispatcherHost } from "./model";

const key = "jones.dispatcher.failover-order";
const preferenceSchema = Schema.NullOr(
  Schema.Union([DispatcherFailoverOrder, Schema.Array(EnvironmentId)]),
);
type StoredOrder = typeof preferenceSchema.Type;
const isRevisioned = Schema.is(DispatcherFailoverOrder);
const readCache = () => readLocalStorageValue(key, null, preferenceSchema);
const writeCache = (order: DispatcherFailoverOrder) =>
  writeLocalStorageValue<StoredOrder, typeof preferenceSchema.Encoded>(
    key,
    order,
    null,
    preferenceSchema,
  );

function revisioned(value: StoredOrder): DispatcherFailoverOrder | null {
  return isRevisioned(value)
    ? value
    : value === null
      ? null
      : migrateDispatcherFailoverOrder(value);
}

const getOrder = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:get-dispatcher-failover-order",
  tag: "jones.dispatcher.getFailoverOrder",
});
const setOrder = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:set-dispatcher-failover-order",
  tag: "jones.dispatcher.setFailoverOrder",
});
const quiet = { reportFailure: false, reportDefect: false } as const;

/** Wakes reconciliation when the window regains focus or the page becomes visible. */
function subscribeDispatcherWindowWake(wake: () => void): () => void {
  const onFocus = () => wake();
  const onVisibility = () => {
    if (document.visibilityState === "visible") wake();
  };
  window.addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    window.removeEventListener("focus", onFocus);
    document.removeEventListener("visibilitychange", onVisibility);
  };
}

export function useDispatcherFailoverOrder(hosts: readonly DispatcherHost[]) {
  const [stored] = useLocalStorage(key, null, preferenceSchema);
  const cache = revisioned(stored);
  const cacheKey = JSON.stringify(cache);
  const peers = hosts.filter(({ syncGeneration }) => syncGeneration !== undefined);
  const peersKey = JSON.stringify(
    peers.map(({ environmentId, syncGeneration, canRotate }) => [
      environmentId,
      syncGeneration,
      canRotate,
    ]),
  );
  const readOrder = useAtomCommand(getOrder, quiet);
  const writeOrder = useAtomCommand(setOrder, quiet);
  // An edit made before any host answered was based on a possibly stale cache.
  const observed = useRef(false);
  const unobservedEdit = useRef<DispatcherFailoverOrder | null>(null);
  const sync = useEffectEvent((signal: AbortSignal) => {
    const raw = readCache();
    if (raw !== null && !isRevisioned(raw)) writeCache(migrateDispatcherFailoverOrder(raw));
    return syncDispatcherFailoverOrder(
      peers.map(({ environmentId, canRotate }) => ({
        read: async () => {
          const result = await readOrder({ environmentId, input: {} }, { signal });
          return result._tag === "Success" ? result.value : undefined;
        },
        ...(canRotate
          ? {
              write: async (input) => {
                const result = await writeOrder({ environmentId, input }, { signal });
                return result._tag === "Success" ? result.value : undefined;
              },
            }
          : {}),
      })),
      async (update) => {
        const current = revisioned(readCache());
        let next = update(current);
        const edit = unobservedEdit.current;
        if (!signal.aborted) {
          observed.current = true;
          unobservedEdit.current = null;
          if (edit) next = rebaseUnobservedDispatcherEdit(next, edit);
        }
        if (next && !sameDispatcherFailoverOrder(current, next)) writeCache(next);
        return revisioned(readCache());
      },
      signal,
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reconcile the durable cache on connection generation, local edits and window focus, retrying transient peer failures.
  useEffect(() => {
    if (cacheKey === "null" && peersKey === "[]") return;
    return startDispatcherFailoverReconciliation(
      (signal) => sync(signal),
      subscribeDispatcherWindowWake,
    );
  }, [peersKey, cacheKey]);

  return {
    order: cache?.environmentIds ?? [],
    setOrder: (ids: readonly EnvironmentId[]) => {
      const next = editDispatcherFailoverOrder(revisioned(readCache()), ids);
      if (!observed.current) unobservedEdit.current = next;
      writeCache(next);
    },
  };
}
