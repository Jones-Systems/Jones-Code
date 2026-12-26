import { RegistryContext } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useContext, useEffect, useRef } from "react";
import type {
  SettlementOriginResolver,
  SettlementThreadFamilyEvidence,
} from "@t3tools/client-runtime/jones/settlement-notifications";
import { resolveSettlementOrigins } from "./resolveOrigins";
import { toastManager } from "../../components/ui/toast";
import { useEnvironmentIds } from "../../state/environments";
import { environmentShell } from "../../state/shell";
import { threadFamilies } from "../../state/threads";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { getSettlementNotificationController } from "./controller";
import { isRenderedToastLimited } from "./renderedToastLimit";
import {
  SettlementNotificationToastContent,
  SingleSettlementToastBody,
} from "./SettlementNotificationToastContent";

const EMPTY_FAMILIES: ReadonlyArray<SettlementThreadFamilyEvidence> = Object.freeze([]);
const EMPTY_FAMILIES_ATOM = Atom.make(EMPTY_FAMILIES).pipe(
  Atom.withLabel("jones-settlement-notification-families:empty"),
);

function sameFamilies(
  previous: ReadonlyArray<SettlementThreadFamilyEvidence>,
  next: ReadonlyArray<SettlementThreadFamilyEvidence>,
): boolean {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  for (let index = 0; index < previous.length; index += 1) {
    const left = previous[index]!;
    const right = next[index]!;
    if (
      left.threadId !== right.threadId ||
      left.generation !== right.generation ||
      left.family !== right.family
    ) {
      return false;
    }
  }
  return true;
}

// The family atom keys each read to the current authoritative shell generation. A pending or
// failed read stays unknown; it must never be presented to the controller as an empty family.
const notificationFamiliesAtom = Atom.family((key: string) => {
  const [environmentId, threadIds] = JSON.parse(key) as [EnvironmentId, ThreadId[]];
  return Atom.make((get): ReadonlyArray<SettlementThreadFamilyEvidence> => {
    if (threadIds.length === 0) return EMPTY_FAMILIES;
    const state = get(environmentShell.stateValueAtom(environmentId));
    if (state.generation <= 0) return EMPTY_FAMILIES;
    const next: SettlementThreadFamilyEvidence[] = [];
    for (const threadId of threadIds) {
      const result = get(threadFamilies.familyAtom(environmentId, threadId));
      if (AsyncResult.isSuccess(result) && !result.waiting) {
        next.push({ threadId, generation: state.generation, family: result.value });
      }
    }
    return next.length === 0 ? EMPTY_FAMILIES : next;
  }).pipe(
    Atom.withEquality(sameFamilies),
    Atom.setIdleTTL(0),
    Atom.withLabel(`jones-settlement-notification-families:${key}`),
  );
});

type SettlementEnvironmentObserver = {
  observe: () => void;
  syncFamiliesSubscription: () => void;
  dispose: () => void;
};

function observeSettlementEnvironments({
  controller,
  registry,
  ids,
}: {
  controller: ReturnType<typeof getSettlementNotificationController>;
  registry: AtomRegistry.AtomRegistry;
  ids: readonly EnvironmentId[];
}): (() => void) | undefined {
  controller.noteCatalog(ids);
  if (ids.length === 0) return;

  let disposed = false;
  let observing = false;
  let draining = false;
  let syncQueued = false;
  const pendingObservers = new Set<SettlementEnvironmentObserver>();

  const drainPendingObservers = () => {
    if (draining) return;
    draining = true;
    try {
      while (!disposed && !observing && pendingObservers.size > 0) {
        const next = pendingObservers.values().next().value;
        if (next === undefined) break;
        pendingObservers.delete(next);
        next.observe();
      }
    } finally {
      draining = false;
    }
  };

  const observers: SettlementEnvironmentObserver[] = ids.map((environmentId) => {
    const stateAtom = environmentShell.stateValueAtom(environmentId);
    const resolveOrigins: SettlementOriginResolver = (arrivals) =>
      resolveSettlementOrigins(environmentId, arrivals);
    let familyKey = "";
    let familiesAtom: Atom.Atom<ReadonlyArray<SettlementThreadFamilyEvidence>> =
      EMPTY_FAMILIES_ATOM;
    let stopFamilies: (() => void) | null = null;
    let stopState: () => void = () => {};
    let lastState: Atom.Type<typeof stateAtom> | undefined;
    let lastFamilies: ReadonlyArray<SettlementThreadFamilyEvidence> | undefined;

    const observe = () => {
      if (disposed) return;
      if (observing) {
        pendingObservers.add(observer);
        return;
      }
      pendingObservers.delete(observer);
      const state = registry.get(stateAtom);
      const families =
        familiesAtom === EMPTY_FAMILIES_ATOM ? EMPTY_FAMILIES : registry.get(familiesAtom);
      if (state === lastState && families === lastFamilies) return;
      lastState = state;
      lastFamilies = families;
      observing = true;
      try {
        controller.observe(environmentId, state, { resolveOrigins, families });
      } finally {
        observing = false;
      }
      syncFamiliesSubscription();
      drainPendingObservers();
    };

    const syncFamiliesSubscription = () => {
      if (disposed) return;
      const threadIds = controller.getTrackedThreadIds(environmentId);
      const nextKey = threadIds.length === 0 ? "" : JSON.stringify([environmentId, threadIds]);
      if (nextKey === familyKey) return;
      stopFamilies?.();
      stopFamilies = null;
      familyKey = nextKey;
      familiesAtom = nextKey === "" ? EMPTY_FAMILIES_ATOM : notificationFamiliesAtom(nextKey);
      if (familiesAtom !== EMPTY_FAMILIES_ATOM) {
        stopFamilies = registry.subscribe(familiesAtom, observe);
      }
      observe();
    };

    const observer: SettlementEnvironmentObserver = {
      observe,
      syncFamiliesSubscription,
      dispose() {
        stopFamilies?.();
        stopFamilies = null;
        stopState();
      },
    };

    stopState = registry.subscribe(stateAtom, observe);

    return observer;
  });

  const scheduleSync = () => {
    if (disposed || syncQueued) return;
    syncQueued = true;
    queueMicrotask(() => {
      syncQueued = false;
      if (disposed) return;
      for (const observer of observers) observer.syncFamiliesSubscription();
    });
  };

  const stopController = controller.subscribe(() => {
    if (disposed) return;
    if (observing) {
      scheduleSync();
      return;
    }
    for (const observer of observers) observer.syncFamiliesSubscription();
  });

  for (const observer of observers) {
    observer.syncFamiliesSubscription();
    observer.observe();
  }

  return () => {
    disposed = true;
    pendingObservers.clear();
    stopController();
    for (const observer of observers) observer.dispose();
  };
}

export function SettlementNotificationCoordinator() {
  const controller = getSettlementNotificationController();
  const registry = useContext(RegistryContext);
  const environmentIds = useEnvironmentIds();
  const environmentIdsKey = environmentIds.join("\0");
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publish committed navigation to notification callbacks retained by the toast manager.
  useEffect(() => {
    navigateRef.current = navigate;
  }, [navigate]);
  const toastId = useRef<string | null>(null);
  const generation = useRef(0);
  const collapsedIds = useRef(new Set<string>());
  // Entries the current toast already lists; a new one is an arrival the user has not been shown.
  const listedIds = useRef<ReadonlySet<string>>(new Set());

  // Observe environment shells and family evidence imperatively so streaming ticks never re-render
  // React components, and run before hydration so cached child metadata hides children immediately.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reconcile enabled environment shell and family subscriptions with the settlement controller.
  useEffect(() => {
    const ids =
      environmentIdsKey.length === 0 ? [] : (environmentIdsKey.split("\0") as EnvironmentId[]);
    return observeSettlementEnvironments({ controller, registry, ids });
  }, [controller, registry, environmentIdsKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the settlement controller subscription and close its toast when the mounted coordinator retires.
  useEffect(() => {
    const currentGeneration = ++generation.current;
    let active = true;
    const reconcile = () => {
      if (!active) return;
      const { visible } = controller.getSnapshot();
      const visibleIds = new Set(visible.map((entry) => entry.id));
      for (const id of collapsedIds.current) {
        if (!visibleIds.has(id)) collapsedIds.current.delete(id);
      }
      if (visible.length === 0) {
        const id = toastId.current;
        toastId.current = null;
        listedIds.current = new Set();
        if (id !== null) toastManager.close(id);
        return;
      }
      const shownIds = visible.map((entry) => entry.id);
      const arrived = shownIds.some((id) => !listedIds.current.has(id));
      listedIds.current = new Set(shownIds);
      const buried = toastId.current;
      if (buried !== null && arrived && isRenderedToastLimited(buried)) {
        // An update keeps the toast behind the newer ones hiding it, so a new settlement would
        // wait there until they close. Raise it as a new toast; a programmatic close is not a
        // dismissal and acknowledges nothing.
        toastId.current = null;
        toastManager.close(buried);
      }
      const onCollapsedChange = (ids: Set<string>) => {
        // Retained toast content seeds from this same Set when its panel remounts.
        collapsedIds.current.clear();
        for (const id of ids) collapsedIds.current.add(id);
      };
      const onOpen = (entry: (typeof visible)[number]) => {
        void navigateRef.current({
          to: "/$environmentId/$threadId",
          params: { environmentId: entry.environmentId, threadId: entry.threadId },
        });
      };
      const singleEntry = visible.length === 1 ? visible[0] : undefined;
      const content =
        singleEntry === undefined ? (
          <SettlementNotificationToastContent
            entries={visible}
            collapsedIds={collapsedIds.current}
            onCollapsedChange={onCollapsedChange}
            onOpen={onOpen}
            onDismiss={(entry) => controller.dismiss([entry.id])}
          />
        ) : undefined;
      const singleBody =
        singleEntry !== undefined ? (
          <SingleSettlementToastBody
            entry={singleEntry}
            collapsedIds={collapsedIds.current}
            onCollapsedChange={onCollapsedChange}
            onOpen={onOpen}
          />
        ) : undefined;
      const options = {
        title: singleEntry !== undefined ? "Thread settled" : `${visible.length} threads settled`,
        description: singleEntry !== undefined ? null : "Settled threads",
        timeout: 0,
        data: {
          explicitDismissOnly: true,
          hideCopyButton: true,
          onClose: () => controller.dismiss(shownIds),
          bodyContent: singleBody,
          expandableContent: content,
          expandableDescriptionTrigger: true,
          expandableCollapseOnOutsidePress: true,
          expandableFitWidth:
            singleEntry === undefined || Boolean(singleEntry.projectRemaining?.length),
          expandableSize: "large" as const,
          expandableLabels: { expand: "Show settled threads", collapse: "Hide settled threads" },
        },
      };
      if (toastId.current !== null) {
        const id = toastId.current;
        toastManager.update(id, {
          ...options,
          onRemove: () => {
            if (toastId.current !== id) return;
            toastId.current = null;
            queueMicrotask(reconcile);
          },
        });
      } else {
        const id = toastManager.add({
          ...options,
          onRemove: () => {
            if (toastId.current !== id) return;
            toastId.current = null;
            queueMicrotask(reconcile);
          },
        });
        toastId.current = id;
      }
    };
    const unsubscribe = controller.subscribe(reconcile);
    // Let the parent ToastProvider subscribe before publishing on a remount.
    void controller.hydrate().then(reconcile);
    const flush = () => {
      void controller.flush();
    };
    window.addEventListener("pagehide", flush);
    return () => {
      active = false;
      unsubscribe();
      window.removeEventListener("pagehide", flush);
      flush();
      // StrictMode's immediate re-subscription retains the same toast and expansion.
      queueMicrotask(() => {
        if (generation.current !== currentGeneration) return;
        const id = toastId.current;
        toastId.current = null;
        if (id !== null) toastManager.close(id);
      });
    };
  }, [controller]);

  return null;
}
