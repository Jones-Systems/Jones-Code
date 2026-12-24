import { migrationReview } from "./migrationLimit";
import { randomUUID } from "../../lib/utils";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import type {
  JonesInstallPlan,
  JonesInstallPlanState,
  JonesInstallPlanSelection,
} from "@t3tools/contracts/jones/installPlan";
import {
  evaluateDeviceJoinability,
  type InstallPlanDeviceObservation,
  type JoinBlockedHistory,
  type StatusPollHealth,
} from "@t3tools/client-runtime/jones/install-plan";

export interface InstallStatusDevice extends InstallPlanDeviceObservation {
  readonly environmentId: EnvironmentId;
  /** The compact display name, such as "Mini". */
  readonly label: string;
  /** The full device name for hover and technical details, such as "MJones’s Mac mini". */
  readonly fullLabel?: string;
  readonly lastObservedAt?: string;
  readonly directStatus?: true;
}
export interface InstallStatusSnapshot {
  readonly updatedAt: number;
  readonly previewId: string;
  readonly previewLaptop: {
    readonly autoInstall?: boolean;
    readonly extendedMigration?: boolean;
    readonly migrationSeconds?: number;
  };
  readonly native: JonesInstallPlanState | null;
  readonly desktop: DesktopUpdateState | null;
  readonly devices: readonly InstallStatusDevice[];
  readonly open: boolean;
  readonly collapsed: boolean;
  readonly showLast: boolean;
  readonly historySelection: number;
  readonly historyPlanId: string | null;
  readonly historyPlan: JonesInstallPlan | null;
  readonly historyDocumentRevision: number | undefined;
  readonly nativeRefusal: string | null;
  readonly previewSelection: readonly JonesInstallPlanSelection[];
  readonly error: string | null;
  /** A device whose details open with the next displayed plan, such as a Recovery history jump. */
  readonly focusEnvironmentId: EnvironmentId | null;
  /** Automatic status refresh results by environment, written by the status poller. */
  readonly pollHealth: Readonly<Partial<Record<EnvironmentId, StatusPollHealth>>>;
  readonly joinCheckHistory: Readonly<Partial<Record<EnvironmentId, JoinBlockedHistory>>>;
  /** Devices where auto-install paused and requires manual review for the current staged build. */
  readonly autoInstallHolds: Readonly<
    Partial<
      Record<
        EnvironmentId,
        {
          readonly planId: string;
          readonly stagedHandle: string;
          readonly reason: string;
        }
      >
    >
  >;
}

export function archivedPlanFrom(state: JonesInstallPlanState | null, planId: string) {
  return state?.last?.planId === planId ? state.last : null;
}

export function selectedHistoryPlan(snapshot: InstallStatusSnapshot) {
  if (snapshot.historyPlanId === null) return snapshot.native?.last ?? null;
  const last = archivedPlanFrom(snapshot.native, snapshot.historyPlanId);
  const detail = snapshot.historyPlan;
  return last !== null && (detail === null || last.revision > detail.revision) ? last : detail;
}

export function isOlderNativeState(
  previous: JonesInstallPlanState | null,
  incoming: JonesInstallPlanState,
) {
  if (previous === null) return false;
  if (previous.documentRevision !== undefined || incoming.documentRevision !== undefined) {
    if (incoming.documentRevision === undefined) return true;
    if (previous.documentRevision !== undefined) {
      return incoming.documentRevision < previous.documentRevision;
    }
    return false;
  }
  const { current, last } = previous;
  const next = incoming.current;
  if (incoming.readOnly !== undefined) return false;
  if (next === null && current !== null && incoming.last?.planId !== current.planId) return true;
  if (last !== null) {
    if (next?.planId === last.planId) return true;
    if (incoming.last === null) return true;
    if (
      incoming.last.planId === last.planId
        ? incoming.last.revision < last.revision
        : Date.parse(incoming.last.createdAt) < Date.parse(last.createdAt)
    )
      return true;
  }
  return (
    current !== null &&
    next !== null &&
    (current.planId === next.planId
      ? current.revision > next.revision
      : Date.parse(current.createdAt) > Date.parse(next.createdAt))
  );
}

export function statusTurn(observation: InstallStatusDevice["observation"]) {
  return observation.unsupportedAt ?? observation.heardAt ?? Number.NEGATIVE_INFINITY;
}

function mergeDeviceStatus(
  previous: InstallStatusDevice | undefined,
  next: InstallStatusDevice,
): InstallStatusDevice {
  if (previous === undefined || previous === next) return next;
  const before = statusTurn(previous.observation);
  const after = statusTurn(next.observation);
  // The update stream and enrollment reads have independent clocks.
  const olderEnrollment =
    previous.observation.freshness === "fresh" &&
    previous.lastObservedAt !== undefined &&
    next.lastObservedAt !== undefined &&
    Date.parse(next.lastObservedAt) < Date.parse(previous.lastObservedAt);
  const placeholder =
    next.fleetStatus === undefined &&
    next.fleetStatusState === "pending" &&
    previous.fleetStatus !== undefined;
  if (next.observation.freshness === "fresh" && (olderEnrollment || placeholder)) {
    const { fleetStatus: _status, fleetStatusState: _state, lastObservedAt: _at, ...rest } = next;
    const { fleetStatus, fleetStatusState, lastObservedAt } = previous;
    next = {
      ...rest,
      ...(fleetStatus === undefined ? {} : { fleetStatus }),
      ...(fleetStatusState === undefined ? {} : { fleetStatusState }),
      ...(lastObservedAt === undefined ? {} : { lastObservedAt }),
    };
  }
  if (
    after < before &&
    (previous.directStatus ||
      next.observation.freshness === "fresh" ||
      next.observation.freshness === "unsupported")
  )
    return {
      ...next,
      observation: previous.observation,
      ...(previous.directStatus ? { directStatus: true as const } : {}),
    };
  return next;
}

function updateJoinCheckHistory(
  devices: readonly InstallStatusDevice[],
  previous: InstallStatusSnapshot["joinCheckHistory"],
  now: string,
) {
  const history: Partial<Record<EnvironmentId, JoinBlockedHistory>> = {};
  for (const device of devices) {
    const id = device.environmentId;
    const existing = previous[id];
    const evaluation = evaluateDeviceJoinability(device);
    if (evaluation.selectable) {
      if (existing !== undefined)
        history[id] = existing.clearedAt === undefined ? { ...existing, clearedAt: now } : existing;
    } else if (existing?.code !== evaluation.code || existing.clearedAt !== undefined) {
      const { code, category, reason } = evaluation;
      history[id] = { code, category, reason, firstSeenAt: now, lastSeenAt: now };
    } else {
      history[id] = existing.lastSeenAt === now ? existing : { ...existing, lastSeenAt: now };
    }
  }
  return history;
}

// A reissued artifact can have the same source. A stale click must not authorize it.
function previewIdentity(snapshot: InstallStatusSnapshot) {
  const { native, desktop } = snapshot;
  const build = desktop?.jones?.provenance;
  return JSON.stringify([
    native?.laptop.environmentId,
    native?.current?.planId,
    native?.view.laptopAutoInstall,
    native?.view.autoInstall,
    native && migrationReview(native, build)?.key,
    build?.buildStartedAt,
    build?.artifactId,
    build?.sourceSha,
    build?.sourceTree,
    build?.version ??
      desktop?.downloadedVersion ??
      desktop?.availableVersion ??
      desktop?.currentVersion,
    desktop?.jones?.stagedHandle,
  ]);
}

export function createInstallStatusStore() {
  let snapshot: InstallStatusSnapshot = {
    updatedAt: Date.now(),
    previewId: randomUUID(),
    previewLaptop: {},
    native: null,
    desktop: null,
    devices: [],
    open: false,
    collapsed: false,
    showLast: false,
    historySelection: 0,
    historyPlanId: null,
    historyPlan: null,
    historyDocumentRevision: undefined,
    nativeRefusal: null,
    previewSelection: [],
    error: null,
    focusEnvironmentId: null,
    pollHealth: {},
    joinCheckHistory: {},
    autoInstallHolds: {},
  };
  const listeners = new Set<() => void>();
  const collapsedByPlan = new Map<string, boolean>();
  let desk: unknown;
  const visiblePlanId = () =>
    (snapshot.showLast
      ? (snapshot.historyPlanId ?? snapshot.native?.last?.planId)
      : snapshot.native?.current?.planId) ?? "preview";
  return {
    get: () => snapshot,
    historySelection: () => snapshot.historySelection,
    bindDesk(key: unknown) {
      const historySelection = snapshot.historySelection + 1;
      if (desk !== undefined && key !== desk) {
        collapsedByPlan.clear();
        this.update({
          native: null,
          nativeRefusal: null,
          devices: [],
          desktop: null,
          showLast: false,
          historySelection,
          historyPlanId: null,
          historyPlan: null,
          historyDocumentRevision: undefined,
          previewSelection: [],
          previewLaptop: {},
          error: null,
          autoInstallHolds: {},
        });
      } else this.update({ historySelection, historyPlan: null });
      desk = key;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    update(patch: Partial<InstallStatusSnapshot>) {
      const { native: offered, nativeRefusal, historyPlan: detail, devices, ...rest } = patch;
      const previousState = snapshot.native;
      // A storage/schema refusal can withhold the ledger and its revision. Keep the last known
      // history visible while closing admission until the desk supplies a usable state again.
      const incoming =
        offered?.readOnly !== undefined &&
        offered.documentRevision === undefined &&
        previousState !== null
          ? { ...previousState, laptop: offered.laptop, readOnly: offered.readOnly }
          : offered;
      const withheldLedger = incoming !== offered;
      const stale =
        !withheldLedger && incoming != null && isOlderNativeState(previousState, incoming);
      const olderLaptop =
        incoming != null &&
        previousState != null &&
        incoming.documentRevision === previousState.documentRevision &&
        Date.parse(incoming.laptop.observedAt) < Date.parse(previousState.laptop.observedAt);
      const native = stale || olderLaptop || incoming === undefined ? previousState : incoming;
      const planId = rest.historyPlanId === undefined ? snapshot.historyPlanId : rest.historyPlanId;
      const previous = snapshot.historyPlan?.planId === planId ? snapshot.historyPlan : null;
      const acceptsDetail =
        !stale &&
        (detail === null ||
          (detail !== undefined &&
            detail.planId === planId &&
            detail.revision >= (previous?.revision ?? 0)));
      const historyPlan = acceptsDetail ? (detail ?? null) : previous;
      const now = Date.now();
      const mergedDevices = devices?.map((device) =>
        mergeDeviceStatus(
          snapshot.devices.find((item) => item.environmentId === device.environmentId),
          device,
        ),
      );
      const next = {
        ...snapshot,
        ...rest,
        updatedAt: now,
        native,
        historyPlan,
        historyDocumentRevision:
          historyPlan === null
            ? undefined
            : acceptsDetail
              ? native?.documentRevision
              : snapshot.historyDocumentRevision,
        ...(!stale && !olderLaptop && nativeRefusal !== undefined ? { nativeRefusal } : {}),
        ...(mergedDevices === undefined
          ? {}
          : {
              devices: mergedDevices,
              joinCheckHistory: updateJoinCheckHistory(
                mergedDevices,
                snapshot.joinCheckHistory,
                new Date(now).toISOString(),
              ),
            }),
      };
      snapshot =
        previewIdentity(snapshot) !== previewIdentity(next) || (snapshot.open && !next.open)
          ? { ...next, previewId: randomUUID(), previewSelection: [], previewLaptop: {} }
          : next;
      for (const listener of listeners) listener();
      return !stale;
    },
    open(
      showLast = false,
      planId = showLast ? snapshot.native?.last?.planId : undefined,
      focusEnvironmentId: EnvironmentId | null = null,
    ) {
      const id = (showLast ? planId : snapshot.native?.current?.planId) ?? "preview";
      this.update({
        open: true,
        showLast,
        historySelection: snapshot.historySelection + 1,
        historyPlanId: planId ?? null,
        collapsed: collapsedByPlan.get(id) ?? false,
        focusEnvironmentId,
      });
    },
    collapse(collapsed: boolean) {
      collapsedByPlan.set(visiblePlanId(), collapsed);
      this.update({ collapsed });
    },
  };
}
export type InstallStatusStore = ReturnType<typeof createInstallStatusStore>;
export const installStatusStore = createInstallStatusStore();
