import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useRef, useSyncExternalStore } from "react";
import type { SettlementOriginResolver } from "@t3tools/client-runtime/jones/settlement-notifications";
import { resolveSettlementOrigins } from "./resolveOrigins";
import { toastManager } from "../../components/ui/toast";
import { useEnvironmentIds } from "../../state/environments";
import { environmentShell } from "../../state/shell";
import { threadFamilies } from "../../state/threads";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getSettlementNotificationController } from "./controller";
import { isRenderedToastLimited } from "./renderedToastLimit";
import {
  SettlementNotificationToastContent,
  SingleSettlementToastBody,
} from "./SettlementNotificationToastContent";

type Controller = ReturnType<typeof getSettlementNotificationController>;

export function SettlementNotificationCoordinator() {
  const controller = getSettlementNotificationController();
  const environmentIds = useEnvironmentIds();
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reconcile the notification controller with the committed enabled-environment catalog.
  useEffect(() => controller.noteCatalog(environmentIds), [controller, environmentIds]);
  return environmentIds.map((environmentId) => (
    <EnvironmentObserver
      key={environmentId}
      environmentId={environmentId}
      controller={controller}
    />
  ));
}

// The family atom keys each read to the current authoritative shell generation. A pending or
// failed read stays unknown; it must never be presented to the controller as an empty family.
const notificationFamiliesAtom = Atom.family((key: string) => {
  const [environmentId, threadIds] = JSON.parse(key) as [EnvironmentId, ThreadId[]];
  return Atom.make((get) => {
    const state = get(environmentShell.stateValueAtom(environmentId));
    return threadIds.flatMap((threadId) => {
      const result = get(threadFamilies.familyAtom(environmentId, threadId));
      return state.generation > 0 && AsyncResult.isSuccess(result) && !result.waiting
        ? [{ threadId, generation: state.generation, family: result.value }]
        : [];
    });
  });
});

function EnvironmentObserver({
  environmentId,
  controller,
}: {
  environmentId: EnvironmentId;
  controller: Controller;
}) {
  const state = useAtomValue(environmentShell.stateValueAtom(environmentId));
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const key = JSON.stringify([
    environmentId,
    snapshot.visible
      .filter((entry) => entry.environmentId === environmentId)
      .map((entry) => entry.threadId)
      .sort(),
  ]);
  const families = useAtomValue(notificationFamiliesAtom(key));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Feed committed shell and family evidence into settlement detection without treating pending family reads as empty.
  useEffect(() => {
    const resolveOrigins: SettlementOriginResolver = (arrivals) =>
      resolveSettlementOrigins(environmentId, arrivals);
    controller.observe(environmentId, state, { resolveOrigins, families });
  }, [controller, environmentId, state, families]);
  return null;
}
