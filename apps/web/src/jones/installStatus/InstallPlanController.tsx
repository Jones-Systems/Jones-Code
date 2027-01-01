import { useEffect, useRef } from "react";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import {
  advanceInstallPlan,
  type InstallPlanDriver,
} from "@t3tools/client-runtime/jones/install-plan";
import { useEnvironments } from "../../state/environments";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentSession, readEnvironmentScopeAccess } from "../../state/session";
import { jonesUpdates } from "../updates/jonesUpdates";
import {
  installStatusStore,
  isOlderNativeState,
  type InstallStatusStore,
  type InstallStatusDevice,
} from "./panelUi";
import {
  bindInstallPlanServices,
  currentPlanHostAuthority,
  installPlanServices,
  requestInstallPlan,
  requireWritablePlan,
  type InstallPlanServices,
} from "./services";
import { claimantId, openInstallStatus } from "./entrypoints";
import { productionInstallPlanServices } from "./production";
import { startInstallStatusPoller } from "./InstallStatusPoller";
import { RecoveryReview } from "./recoveryReview";
import { webJonesJournal, reconcileNativeJonesDuty } from "./executionJournal";

function sameDownloadStatus(
  previous: JonesUpdateState | null | undefined,
  next: JonesUpdateState | null | undefined,
) {
  return (
    previous?.phase === "downloading" &&
    next?.phase === "downloading" &&
    next.capability.downloadProgress === 1 &&
    next.statusRevision !== undefined &&
    previous.statusRevision === next.statusRevision
  );
}

/** One pass per wakeup. Native leases arbitrate windows; this loop never retries a mutation. */
export function startInstallPlanController(
  source: InstallPlanServices,
  store: InstallStatusStore = installStatusStore,
) {
  if (source.bridge.installPlan === undefined) return { wake: () => {}, close: () => {} };
  const unbind = bindInstallPlanServices(source, store);
  const binding = installPlanServices()!;
  const { services } = binding;
  let cancelled = false;
  let running = false;
  let dirty = false;
  let eventRevision = 0;
  let lastSeenPlanId: string | undefined;
  let lastSeenRevision: number | undefined;
  const observedThisPass = new Set<InstallStatusDevice["environmentId"]>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const driver: InstallPlanDriver = {
    claimant: `window:${claimantId()}`,
    now: services.now,
    cancelled: () => cancelled,
    desktop: async (request) => {
      const firstRead = store.get().native === null;
      const result = await requestInstallPlan(request, binding);
      if (!cancelled && firstRead && store.get().native?.current != null) openInstallStatus();
      if (
        request.type === "read" &&
        result.refused === undefined &&
        result.state.readOnly === undefined
      ) {
        const accepted = store.get().native;
        const read =
          accepted !== null && isOlderNativeState(accepted, result.state)
            ? { state: accepted }
            : result;
        requireWritablePlan(binding, read);
        return read;
      }
      return result;
    },
    observe: async (id) => {
      // A poll or manual refresh may have superseded this pass while another host was slow.
      if (observedThisPass.has(id)) {
        const current = store.get().devices.find((device) => device.environmentId === id);
        if (current !== undefined) return current;
      }
      const observed = await services.observe(id);
      if (!cancelled)
        store.update({
          devices: store.get().devices.map((d) => (d.environmentId === id ? observed : d)),
        });
      return observed;
    },
    authority: (device) => currentPlanHostAuthority(binding, device),
    operation: async (id, request) => {
      const result = await services.operation(id, request);
      if ("binding" in result || "recoveredCleanup" in result || "receipt" in result)
        throw new Error("Unexpected recovery result for an operation.");
      return result;
    },
    host: services.host,
    preflight: async (id, input) => {
      const result = await services.operation(id, { action: "recoveryPreflight", input });
      if (!("binding" in result)) throw new Error("Recovery preflight is unavailable.");
      return result;
    },
    autoInstallHeld: (id, stagedHandle) => {
      const planId = store.get().native?.current?.planId;
      const held = store.get().autoInstallHolds[id];
      return planId !== undefined && held?.planId === planId && held.stagedHandle === stagedHandle;
    },
    onAutoInstallHold: (id, hold) => {
      if (cancelled) return;
      const planId = store.get().native?.current?.planId;
      const current = store.get().autoInstallHolds;
      if (hold === null || planId === undefined) {
        if (current[id] === undefined) return;
        const next = { ...current };
        delete next[id];
        store.update({ autoInstallHolds: next });
        return;
      }
      const existing = current[id];
      if (
        existing?.planId === planId &&
        existing.stagedHandle === hold.stagedHandle &&
        existing.reason === hold.reason
      )
        return;
      store.update({
        autoInstallHolds: {
          ...current,
          [id]: { planId, stagedHandle: hold.stagedHandle, reason: hold.reason },
        },
      });
    },
  };
  const wake = () => {
    if (cancelled) return;
    if (running) {
      dirty = true;
      return;
    }
    running = true;
    dirty = false;
    void (async () => {
      const revision = eventRevision;
      const desktop = await services.bridge.getUpdateState();
      if (cancelled) return;
      if (revision === eventRevision) store.update({ desktop });
      const devices = services.devices();
      store.update({ devices });
      // On first mount, learn Laptop's local IPC identity before probing remote hosts.
      if (store.get().native === null && devices.length > 0) await driver.desktop({ type: "read" });
      if (cancelled) return;
      const laptopId = store.get().native?.laptop.environmentId;
      observedThisPass.clear();
      await Promise.allSettled(
        devices
          .filter((device) => device.environmentId !== laptopId)
          .slice(0, 16)
          .map(async ({ environmentId }) => {
            await driver.observe(environmentId);
            observedThisPass.add(environmentId);
          }),
      );
      if (!cancelled) await advanceInstallPlan(driver);
      if (!cancelled) {
        await webJonesJournal.load();
        const duties = webJonesJournal.getSnapshot().duties.filter((d) => d.kind === "native");
        for (const duty of duties) {
          if (cancelled || duty.native === undefined) break;
          const result = await requestInstallPlan(
            { type: "read", commandId: duty.native.commandId },
            binding,
          );
          await reconcileNativeJonesDuty(result);
        }
      }
    })()
      .catch((error: unknown) => {
        if (!cancelled)
          store.update({
            error: error instanceof Error ? error.message : "Install status could not be read.",
          });
      })
      .finally(() => {
        running = false;
        if (!cancelled) {
          if (timer !== undefined) clearTimeout(timer);
          timer = setTimeout(wake, dirty ? 0 : 15_000);
        }
      });
  };
  const checkPlanChange = () => {
    if (cancelled) return;
    const accepted = store.get().native;
    const currentHolds = store.get().autoInstallHolds;
    const holdEntries = Object.entries(currentHolds);
    if (holdEntries.length > 0) {
      const plan = accepted?.current;
      const nextHolds: Record<
        string,
        { readonly planId: string; readonly stagedHandle: string; readonly reason: string }
      > = {};
      let pruned = false;
      for (const [envId, entry] of holdEntries) {
        if (entry === undefined) continue;
        const device = plan?.devices.find((d) => d.environmentId === envId);
        if (
          plan !== null &&
          plan !== undefined &&
          entry.planId === plan.planId &&
          device?.membership === "selected" &&
          device.autoInstall === true
        ) {
          nextHolds[envId] = entry;
        } else {
          pruned = true;
        }
      }
      if (pruned) store.update({ autoInstallHolds: nextHolds });
    }
    const planId = accepted?.current?.planId;
    const revision = accepted?.current?.revision;
    if (planId === lastSeenPlanId && revision === lastSeenRevision) return;
    lastSeenPlanId = planId;
    lastSeenRevision = revision;
    if (running) dirty = true;
    // A repeated read broadcast must not turn the bounded runner into a spin loop.
    else wake();
  };
  const stopStore = store.subscribe(checkPlanChange);
  const stopPlan = services.bridge.onInstallPlan?.((native) => {
    if (!cancelled) {
      if (!store.update({ native })) return;
      checkPlanChange();
    }
  });
  const stopUpdate = services.bridge.onUpdateState((desktop) => {
    eventRevision++;
    if (!cancelled) {
      const previous = store.get().desktop;
      store.update({ desktop });
      if (!sameDownloadStatus(previous?.jones, desktop.jones)) wake();
    }
  });
  wake();
  return {
    wake,
    close: () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      stopStore();
      stopPlan?.();
      stopUpdate();
      unbind();
    },
  };
}

export function InstallPlanController() {
  const { environments } = useEnvironments();
  const current = useRef(environments);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Event callbacks need the latest connection set without restarting the runner on every status push.
  useEffect(() => {
    current.current = environments;
  }, [environments]);
  const ids = JSON.stringify(environments.map((e) => e.environmentId).sort());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the plan runner, observation subscriptions and their exact lifetimes.
  useEffect(() => {
    const bridge = window.desktopBridge;
    if (bridge?.installPlan === undefined) return;
    const controller = startInstallPlanController({
      ...productionInstallPlanServices(bridge, () => current.current),
      canReadReceipts: (id) =>
        readEnvironmentScopeAccess(id, AuthOrchestrationReadScope).status === "granted",
    });
    // Status refresh is separate from the plan runner's pass: it only reads hosts.
    const poller = startInstallStatusPoller(installPlanServices()!.services);
    const subscribedIds: readonly string[] = JSON.parse(ids);
    const stops = current.current
      .filter(({ environmentId }) => subscribedIds.includes(environmentId))
      .flatMap(({ environmentId }) => {
        const atom = jonesUpdates.observation(environmentId);
        let previous = appAtomRegistry.get(atom);
        return [
          appAtomRegistry.subscribe(atom, (observation) => {
            const sameStatus =
              previous.freshness === "fresh" &&
              observation.freshness === "fresh" &&
              sameDownloadStatus(previous.state, observation.state);
            previous = observation;
            // Byte samples refresh the row without rerunning fleet admission and receipt reads.
            if (sameStatus) {
              installStatusStore.update({
                devices: installStatusStore
                  .get()
                  .devices.map((device) =>
                    device.environmentId === environmentId ? { ...device, observation } : device,
                  ),
              });
            } else controller.wake();
          }),
          appAtomRegistry.subscribe(
            environmentSession.sessionStateAtom(environmentId),
            controller.wake,
          ),
        ];
      });
    return () => {
      for (const stop of stops) stop();
      poller.close();
      controller.close();
    };
  }, [ids]);
  return <RecoveryReview />;
}
