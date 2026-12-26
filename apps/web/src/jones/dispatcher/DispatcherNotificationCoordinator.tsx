import {
  deriveDispatcherFailureRecovery,
  dispatcherSlotFailure,
} from "@t3tools/client-runtime/jones/dispatcher";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  DispatcherHeldRequest,
  DispatcherSlotState,
} from "@t3tools/contracts/jones/dispatcher";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useRef } from "react";

import { toastManager } from "../../components/ui/toast";
import {
  getClientSettings,
  useClientSettings,
  useClientSettingsHydrated,
} from "../../hooks/useSettings";
import { useThreadShell } from "../../state/entities";
import { useEnvironmentThread } from "../../state/threads";
import {
  playNotificationSound,
  threadNotificationTag,
  unlockNotificationAudio,
} from "../../threadNotifications";
import {
  observeDispatcherAlert,
  type DispatcherAlertCursor,
  type DispatcherAlertSnapshot,
} from "./dispatcherAlertTransitions";
import { type DispatcherHost, heldRequestReason } from "./model";
import { readObservedDispatcherSlot } from "./useDispatcherHosts";

/** A thread can report its failure before the slot says that it is already recovering. */
const SLOT_LAG_MS = 5_000;

interface HostAlert {
  readonly title?: string;
  readonly snapshot: DispatcherAlertSnapshot;
  readonly reason?: string | undefined;
  readonly target: ScopedThreadRef | null;
}

function setDispatcherBadge(count: number) {
  void window.desktopBridge
    ?.setNotificationBadge?.({ count, image: null, source: "dispatcher" })
    .catch(() => undefined);
}

function DispatcherHostObserver({
  host,
  onObservation,
  onHeldRequests,
}: {
  readonly host: DispatcherHost;
  readonly onObservation: (host: DispatcherHost, alert: HostAlert | null) => void;
  readonly onHeldRequests: (
    host: DispatcherHost,
    requests: readonly DispatcherHeldRequest[],
  ) => void;
}) {
  const id = host.slot?.binding?.threadId;
  const target = host.available && id ? { environmentId: host.environmentId, threadId: id } : null;
  const kind = dispatcherSlotFailure(host.slot);
  const shell = useThreadShell(target);
  const needDetail =
    !!target &&
    (kind === "run_failed" || kind === "needs_checkout" || shell?.latestRun?.status === "failed");
  const state = useEnvironmentThread(
    needDetail ? target.environmentId : null,
    needDetail ? target.threadId : null,
  );
  const recovery =
    target && needDetail
      ? deriveDispatcherFailureRecovery({
          ref: target,
          projection: Option.getOrUndefined(state.data),
          slotFailure: kind,
          live: false,
          threadError: shell?.runtime,
        })
      : null;
  const alertKind = kind ?? recovery?.kind;
  const runId =
    recovery?.runId ?? (shell?.latestRun?.status === "failed" ? shell.latestRun.runId : undefined);
  const reason =
    recovery?.reason ??
    (alertKind === "run_failed" && runId && shell?.runtime?.lastErrorSource?.startsWith(runId + "@")
      ? (shell.runtime.lastError ?? undefined)
      : undefined);
  // Wait for the failed run identity before baselining; a slot update can precede the detail update.
  const waiting =
    alertKind === "run_failed" &&
    !runId &&
    target &&
    state.status !== "deleted" &&
    Option.isNone(state.error) &&
    state.status !== "live";
  const report = useEffectEvent(
    (snapshot: DispatcherAlertSnapshot | null, error: string | undefined) => {
      onObservation(host, snapshot ? { snapshot, reason: error, target } : null);
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes observed slot transitions to the imperative notification coordinator
  useEffect(() => {
    if (!host.available || !host.slot || waiting) return;
    // A recovery that ends within moments needs no alert. The slot reports one that does not.
    const recovering = kind === "run_failed" && host.slot.recovery?.state === "recovering";
    const snapshot =
      alertKind && !recovering
        ? { kind: alertKind, key: runId ?? id ?? String(host.slot.revision) }
        : null;
    if (kind !== null || alertKind !== "run_failed") {
      report(snapshot, reason);
      return;
    }
    const timer = setTimeout(() => report(snapshot, reason), SLOT_LAG_MS);
    return () => clearTimeout(timer);
  }, [host.available, host.slot, kind, alertKind, waiting, runId, reason, id]);
  const reportHeld = useEffectEvent((slot: DispatcherSlotState) =>
    onHeldRequests(host, slot.heldRequests ?? []),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes newly held requests to the imperative notification coordinator
  useEffect(() => {
    if (host.available && host.slot) reportHeld(host.slot);
  }, [host.available, host.slot]);
  return null;
}

export function DispatcherNotificationCoordinator({
  hosts,
  ready,
  onOpenThread,
  onRotate,
}: {
  readonly hosts: readonly DispatcherHost[];
  readonly ready: boolean;
  readonly onOpenThread: (ref: ScopedThreadRef) => void | Promise<void>;
  readonly onRotate: (host: DispatcherHost, slot: DispatcherSlotState) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const hydrated = useClientSettingsHydrated();
  const enabled = useClientSettings((settings) => settings.dispatcherFailureNotifications);
  const hostCursors = useRef(new Map<DispatcherHost["environmentId"], DispatcherAlertCursor>());
  const heldRuns = useRef(new Map<DispatcherHost["environmentId"], ReadonlySet<string>>());
  const availability = useRef<DispatcherAlertCursor | undefined>(undefined);
  const lastTarget = useRef<ScopedThreadRef | null>(null);
  const pendingBadge = useRef(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- binds audio unlock gestures and the Electron badge-clear event while alerts are enabled
  useEffect(() => {
    if (!enabled) return;
    const unlock = () => {
      if (typeof AudioContext !== "undefined") unlockNotificationAudio();
    };
    window.addEventListener("pointerdown", unlock);
    window.addEventListener("keydown", unlock);
    const clear = window.desktopBridge?.onNotificationBadgeClear?.(() => {
      pendingBadge.current = 0;
    });
    return () => {
      clear?.();
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
      if (pendingBadge.current > 0) {
        pendingBadge.current = 0;
        setDispatcherBadge(0);
      }
    };
  }, [enabled]);

  function notify(alert: HostAlert, host?: DispatcherHost) {
    if (!hydrated || !enabled) return;
    const kind = alert.snapshot.kind;
    const title =
      alert.title ??
      (kind === "run_failed"
        ? gt`Dispatcher turn failed`
        : kind === "needs_checkout"
          ? gt`Dispatcher needs checkout`
          : kind === "needs_reset"
            ? gt`Dispatcher needs reset`
            : gt`Dispatcher unavailable`);
    const detail =
      alert.reason ??
      (kind === "needs_checkout"
        ? gt`The Dispatcher workspace or worktree is unavailable.`
        : kind === "needs_reset"
          ? gt`The backing thread is unavailable.`
          : kind === "unavailable"
            ? gt`No eligible Dispatcher slot is reachable.`
            : undefined);
    const description = [host?.label, detail].filter(Boolean).join(" · ");
    const open = () => {
      window.focus();
      void window.desktopBridge?.revealWindow?.().catch(() => undefined);
      if (alert.target) void onOpenThread(alert.target);
      else void navigate({ to: "/settings/connections" });
    };
    const slot = host?.slot;
    toastManager.add({
      title,
      description,
      type: "error",
      actionProps: { children: alert.target ? gt`Open` : gt`Connections`, onClick: open },
      data: {
        fullDescription: true,
        // A held request has a title of its own, and its Dispatcher is already replaced.
        ...(host?.canRotate && slot && alert.title === undefined
          ? {
              secondaryActionProps: {
                children: gt`Rotate`,
                // The toast can outlive its slot: rotate from the live revision so a
                // slot that has moved on does not fail with a revision conflict.
                onClick: () =>
                  onRotate(host, readObservedDispatcherSlot(host.environmentId) ?? slot),
              },
            }
          : {}),
      },
    });

    void playNotificationSound("input", () => getClientSettings().dispatcherFailureNotifications);
    if (document.visibilityState === "visible" && document.hasFocus()) return;
    if (window.desktopBridge) {
      pendingBadge.current += 1;
      setDispatcherBadge(pendingBadge.current);
    }
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    try {
      const notification = new Notification(title, {
        body: description,
        tag: threadNotificationTag(
          EnvironmentId.make("dispatcher:" + (host?.environmentId ?? "all-hosts")),
          ThreadId.make(kind + ":" + alert.snapshot.key),
        ),
        silent: true,
      });
      notification.addEventListener("click", () => {
        notification.close();
        open();
      });
    } catch {
      // Some browsers only allow notifications from a service worker.
    }
  }

  function observeHost(host: DispatcherHost, alert: HostAlert | null) {
    const next = observeDispatcherAlert(
      hostCursors.current.get(host.environmentId),
      alert?.snapshot ?? null,
    );
    hostCursors.current.set(host.environmentId, next.cursor);
    if (next.notify && alert) notify(alert, host);
  }

  function observeHeldRequests(host: DispatcherHost, requests: readonly DispatcherHeldRequest[]) {
    const { environmentId } = host;
    const seen = heldRuns.current.get(environmentId);
    heldRuns.current.set(
      environmentId,
      new Set([...(seen ?? []), ...requests.map(({ runId }) => runId)]),
    );
    if (!seen) return;
    for (const request of requests)
      if (!seen.has(request.runId))
        notify(
          {
            title: gt`A Dispatcher request was not sent again`,
            snapshot: { kind: "run_failed", key: request.runId + ":held" },
            reason: m(heldRequestReason(request)),
            target: { environmentId, threadId: request.threadId },
          },
          host,
        );
  }

  const observeAvailability = useEffectEvent((currentHosts: readonly DispatcherHost[]) => {
    if (!currentHosts.length && !availability.current) return;
    const knownTarget = currentHosts.find((host) => host.slot?.binding);
    if (knownTarget?.slot?.binding) {
      lastTarget.current = {
        environmentId: knownTarget.environmentId,
        threadId: knownTarget.slot.binding.threadId,
      };
    }
    if (currentHosts.some((host) => host.pending)) return;
    const available = currentHosts.some((host) => host.slot?.binding);
    const failure = available ? null : ({ kind: "unavailable", key: "all-hosts" } as const);
    const next = observeDispatcherAlert(availability.current, failure);
    availability.current = next.cursor;
    if (next.notify && failure) notify({ snapshot: failure, target: lastTarget.current });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- emits an imperative alert when the observed environment set loses its last Dispatcher slot
  useEffect(() => {
    if (ready) observeAvailability(hosts);
  }, [hosts, ready]);

  return hosts.map((host) => (
    <DispatcherHostObserver
      key={host.environmentId}
      host={host}
      onObservation={observeHost}
      onHeldRequests={observeHeldRequests}
    />
  ));
}
