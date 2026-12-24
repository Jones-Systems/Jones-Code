import {
  createEnvironmentRpcCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DispatcherFailoverOrder } from "@t3tools/contracts/jones/dispatcher";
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
import { readLocalStorageValue, useLocalStorage } from "../../hooks/useLocalStorage";
import { subscribeDocumentReturn } from "../../lib/documentActivity";
import { useAtomCommand } from "../../state/use-atom-command";
import type { DispatcherHost } from "./model";

const key = "jones.dispatcher.failover-order";
const preferenceSchema = Schema.NullOr(
  Schema.Union([DispatcherFailoverOrder, Schema.Array(EnvironmentId)]),
);
type StoredOrder = typeof preferenceSchema.Type;
const isRevisioned = Schema.is(DispatcherFailoverOrder);
const readCache = () => readLocalStorageValue(key, null, preferenceSchema);

function revisioned(value: StoredOrder): DispatcherFailoverOrder | null {
  return value === null || isRevisioned(value) ? value : migrateDispatcherFailoverOrder(value);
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

function orderValue<T>(result: AtomCommandResult<T, unknown>) {
  return result._tag === "Success" ? result.value : undefined;
}

export function useDispatcherFailoverOrder(hosts: readonly DispatcherHost[]) {
  const [stored, writeCache] = useLocalStorage(key, null, preferenceSchema);
  const cache = revisioned(stored);
  const cacheKey = JSON.stringify(cache);
  const peers = hosts.flatMap(({ environmentId, syncGeneration, canRotate }) =>
    syncGeneration === undefined ? [] : [{ environmentId, syncGeneration, canRotate }],
  );
  const peersKey = JSON.stringify(peers);
  const readOrder = useAtomCommand(getOrder, quiet);
  const writeOrder = useAtomCommand(setOrder, quiet);
  // An edit made before any host answered was based on a possibly stale cache.
  const observed = useRef(false);
  const unobservedEdit = useRef<DispatcherFailoverOrder | null>(null);
  const sync = useEffectEvent((signal: AbortSignal) => {
    const raw = readCache();
    if (raw !== null && !isRevisioned(raw)) writeCache(migrateDispatcherFailoverOrder(raw));
    return syncDispatcherFailoverOrder(
      peers.map(({ environmentId, canRotate }) => {
        const read = async () =>
          orderValue(await readOrder({ environmentId, input: {} }, { signal }));
        if (!canRotate) return { read };
        const write = async (input: DispatcherFailoverOrder) =>
          orderValue(await writeOrder({ environmentId, input }, { signal }));
        return { read, write };
      }),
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
    return startDispatcherFailoverReconciliation((signal) => sync(signal), subscribeDocumentReturn);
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
