import { useEffect, useSyncExternalStore } from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { admissionAttention, createAdmissionStore } from "./store";
import { useEnvironmentIds } from "../../state/environments";
import { reviewControllerFor, reviewControllersFor, useReviewRegistry } from "./reviewRuntime";
import { remoteAdmissionRequest } from "./runtime";

const stores = new Map<EnvironmentId, ReturnType<typeof createAdmissionStore>>();
const watchers = new Map<
  ReturnType<typeof createAdmissionStore>,
  { count: number; stop: () => void }
>();
export function admissionStoreFor(environmentId: EnvironmentId) {
  let store = stores.get(environmentId);
  if (!store) {
    store = createAdmissionStore((request) => remoteAdmissionRequest(environmentId, request), {
      canDecide: () => reviewControllerFor(environmentId) === null,
    });
    stores.set(environmentId, store);
  }
  return store;
}

export function hasLegacyReviewBarrier(environmentId: EnvironmentId) {
  const state = stores.get(environmentId)?.getSnapshot();
  return Boolean(state && (state.busy || state.unconfirmed.size));
}

function watch(store: ReturnType<typeof createAdmissionStore>) {
  let watcher = watchers.get(store);
  if (!watcher) {
    const refresh = () => {
      if (document.visibilityState !== "hidden") void store.refreshWhenDue();
    };
    const interval = window.setInterval(refresh, 10_000);
    document.addEventListener("visibilitychange", refresh);
    watcher = {
      count: 0,
      stop: () => {
        window.clearInterval(interval);
        document.removeEventListener("visibilitychange", refresh);
      },
    };
    watchers.set(store, watcher);
    refresh();
  }
  watcher.count++;
  return () => {
    if (--watcher.count === 0) {
      watcher.stop();
      watchers.delete(store);
    }
  };
}

export function useAdmission(environmentId: EnvironmentId) {
  const store = admissionStoreFor(environmentId);
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the selected environment admission watcher for the mounted consumer.
  useEffect(() => watch(store), [store]);
  return { ...state, store };
}

export function useAdmissionOverview() {
  const registryRevision = useReviewRegistry();
  const environmentIds = useEnvironmentIds();
  const environmentKey = JSON.stringify(environmentIds);
  const entries = environmentIds.map(admissionStoreFor);
  const reviews = reviewControllersFor(environmentIds, registryRevision);
  const overview = {
    subscribe: (listener: () => void) => {
      const unsubscribes = entries.map(
        (store, index) => reviews[index]?.subscribe(listener) ?? store.subscribe(listener),
      );
      return () => {
        for (const unsubscribe of unsubscribes) unsubscribe();
      };
    },
    getSnapshot: () => {
      let held = 0;
      let unknown = 0;
      let capped = false;
      for (const [index, store] of entries.entries()) {
        const review = reviews[index]?.getSnapshot();
        if (review) {
          if (review.capabilities?.canDecide === false) continue;
          held += review.page?.counts.heldAdmissions ?? 0;
          if (review.loadFailed || !review.page) unknown++;
          continue;
        }
        const attention = admissionAttention(store.getSnapshot());
        held += attention.held;
        if (attention.unknown) unknown++;
        capped = capped || attention.capped;
      }
      return `${held}:${unknown}:${capped ? 1 : 0}`;
    },
  };
  const value = useSyncExternalStore(overview.subscribe, overview.getSnapshot);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own admission watchers for the current environment overview and release them when the catalog changes.
  useEffect(() => {
    const ids = JSON.parse(environmentKey) as readonly EnvironmentId[];
    const controllers = reviewControllersFor(ids, registryRevision);
    const stops = ids.map((environmentId, index) => {
      const review = controllers[index];
      if (review) {
        void review.load();
        return () => {};
      }
      return watch(admissionStoreFor(environmentId));
    });
    return () => {
      for (const stop of stops) stop();
    };
  }, [environmentKey, registryRevision]);
  const [held, unknown, capped] = value.split(":").map(Number);
  return { held: held ?? 0, unknown: unknown ?? 0, capped: capped === 1 };
}
