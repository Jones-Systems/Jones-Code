import { RegistryContext } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg, part, plural, useMessages } from "gt-react";
import { useContext, useEffect, useRef } from "react";
import type {
  SettlementEntry,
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
  hasSettlementDetails,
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

interface NoticeState {
  toastId: string | null;
  readonly collapsedIds: Set<string>;
  /** Entries the current toast already lists; a new one is an arrival the user has not been shown. */
  listedIds: ReadonlySet<string>;
}

const makeNotice = (): NoticeState => ({
  toastId: null,
  collapsedIds: new Set(),
  listedIds: new Set(),
});

const NOTICE_COPY = {
  settled: {
    single: msg("Thread settled"),
    many: (count: number) =>
      msg`${plural({ count }, { one: part`${{ count }} thread settled`, other: part`${{ count }} threads settled` })}`,
    description: msg("Settled threads"),
    expand: msg("Show settled threads"),
    collapse: msg("Hide settled threads"),
  },
  answers: {
    single: msg("Thread answer"),
    many: (count: number) =>
      msg`${plural({ count }, { one: part`${{ count }} thread answer`, other: part`${{ count }} thread answers` })}`,
    description: msg("Thread answers"),
    expand: msg("Show thread answers"),
    collapse: msg("Hide thread answers"),
  },
};
type NoticeKind = keyof typeof NOTICE_COPY;

export function SettlementNotificationCoordinator() {
  const controller = getSettlementNotificationController();
  const registry = useContext(RegistryContext);
  const environmentIds = useEnvironmentIds();
  const environmentIdsKey = environmentIds.join("\0");
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  const messages = useMessages();
  const messagesRef = useRef(messages);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publish committed navigation and translations to notification callbacks retained by the toast manager.
  useEffect(() => {
    navigateRef.current = navigate;
    messagesRef.current = messages;
  }, [navigate, messages]);
  const generation = useRef(0);
  // Answers get their own notice, so clearing settled threads never clears an unread answer.
  const notices = useRef<Record<NoticeKind, NoticeState>>({
    settled: makeNotice(),
    answers: makeNotice(),
  });

  // Observe environment shells and family evidence imperatively so streaming ticks never re-render
  // React components, and run before hydration so cached child metadata hides children immediately.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reconcile enabled environment shell and family subscriptions with the settlement controller.
  useEffect(() => {
    const ids =
      environmentIdsKey.length === 0 ? [] : (environmentIdsKey.split("\0") as EnvironmentId[]);
    return observeSettlementEnvironments({ controller, registry, ids });
  }, [controller, registry, environmentIdsKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the settlement controller subscription and close its toasts when the mounted coordinator retires.
  useEffect(() => {
    const currentGeneration = ++generation.current;
    let active = true;
    const reconcile = () => {
      if (!active) return;
      const { visible } = controller.getSnapshot();
      reconcileNotice(
        "settled",
        visible.filter((entry) => entry.answer === undefined),
      );
      reconcileNotice(
        "answers",
        visible.filter((entry) => entry.answer !== undefined),
      );
    };
    const reconcileNotice = (kind: NoticeKind, visible: readonly SettlementEntry[]) => {
      const notice = notices.current[kind];
      const copy = NOTICE_COPY[kind];
      const m = messagesRef.current;
      const visibleIds = new Set(visible.map((entry) => entry.id));
      for (const id of notice.collapsedIds) {
        if (!visibleIds.has(id)) notice.collapsedIds.delete(id);
      }
      if (visible.length === 0) {
        const id = notice.toastId;
        notice.toastId = null;
        notice.listedIds = new Set();
        if (id !== null) toastManager.close(id);
        return;
      }
      const shownIds = visible.map((entry) => entry.id);
      const arrived = shownIds.some((id) => !notice.listedIds.has(id));
      notice.listedIds = new Set(shownIds);
      const buried = notice.toastId;
      if (buried !== null && arrived && isRenderedToastLimited(buried)) {
        // An update keeps the toast behind the newer ones hiding it, so a new settlement would
        // wait there until they close. Raise it as a new toast; a programmatic close is not a
        // dismissal and acknowledges nothing.
        notice.toastId = null;
        toastManager.close(buried);
      }
      const onCollapsedChange = (ids: Set<string>) => {
        // Retained toast content seeds from this same Set when its panel remounts.
        notice.collapsedIds.clear();
        for (const id of ids) notice.collapsedIds.add(id);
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
            collapsedIds={notice.collapsedIds}
            onCollapsedChange={onCollapsedChange}
            onOpen={onOpen}
            onDismiss={(entry) => controller.dismiss([entry.id])}
          />
        ) : undefined;
      const singleBody =
        singleEntry !== undefined ? (
          <SingleSettlementToastBody
            entry={singleEntry}
            collapsedIds={notice.collapsedIds}
            onCollapsedChange={onCollapsedChange}
            onOpen={onOpen}
          />
        ) : undefined;
      const options = {
        title: singleEntry !== undefined ? m(copy.single) : m(copy.many(visible.length)),
        description: singleEntry !== undefined ? null : m(copy.description),
        timeout: 0,
        data: {
          explicitDismissOnly: true,
          hideCopyButton: true,
          onClose: () => controller.dismiss(shownIds),
          bodyContent: singleBody,
          expandableContent: content,
          expandableDescriptionTrigger: true,
          expandableCollapseOnOutsidePress: true,
          expandableFitWidth: singleEntry === undefined || hasSettlementDetails(singleEntry),
          expandableSize: "large" as const,
          expandableLabels: { expand: m(copy.expand), collapse: m(copy.collapse) },
        },
      };
      if (notice.toastId !== null) {
        const id = notice.toastId;
        toastManager.update(id, {
          ...options,
          onRemove: () => {
            if (notice.toastId !== id) return;
            notice.toastId = null;
            queueMicrotask(reconcile);
          },
        });
      } else {
        const id = toastManager.add({
          ...options,
          onRemove: () => {
            if (notice.toastId !== id) return;
            notice.toastId = null;
            queueMicrotask(reconcile);
          },
        });
        notice.toastId = id;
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
        for (const notice of Object.values(notices.current)) {
          const id = notice.toastId;
          notice.toastId = null;
          if (id !== null) toastManager.close(id);
        }
      });
    };
  }, [controller]);

  return null;
}
