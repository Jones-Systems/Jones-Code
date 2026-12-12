import { verifiedRunningLaptop } from "@t3tools/contracts/jones/installPlan";
import { useSyncExternalStore } from "react";
import { isElectron } from "../../env";
import { installStatusStore, type InstallStatusSnapshot, type InstallStatusStore } from "./panelUi";
import { installPlanServices, subscribeInstallPlanServices } from "./services";

export function runningLaptop({ native, nativeRefusal }: InstallStatusSnapshot, now: number) {
  return isElectron &&
    native?.view.matchRunningLaptop === 1 &&
    native.readOnly === undefined &&
    nativeRefusal === null
    ? verifiedRunningLaptop(native.laptop, native.laptop.environmentId, now)
    : undefined;
}

export function useInstallPlan(store: InstallStatusStore = installStatusStore) {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

export function useInstallPlanBinding() {
  return useSyncExternalStore(subscribeInstallPlanServices, installPlanServices, () => undefined);
}
