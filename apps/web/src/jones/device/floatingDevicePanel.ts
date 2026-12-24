import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import {
  type DeviceTabTarget,
  isConversationSurface,
  rightPanelHostRef,
  selectThreadRightPanelState,
  type ThreadRightPanelState,
  useRightPanelStore,
  withoutSurfaces,
} from "~/rightPanelStore";
import { isThreadPoppedOut } from "~/threadPopoutStore";

import { withAgentDeviceShown, withFloatingDeviceInOpenedPanel } from "./automaticDeviceTabs";

/** The device floating over the chat that owns `threadRef`'s panel. */
function floatingDevice(threadRef: ScopedThreadRef): DeviceTabTarget | null {
  const source =
    usePreviewMiniPlayerStore.getState().byThreadKey[scopedThreadKey(rightPanelHostRef(threadRef))]
      ?.source;
  if (source?.kind !== "device") return null;
  const { kind: _kind, ...target } = source;
  return target;
}

/**
 * Gives a device an agent opened a tab. While devices float, that never opens the panel or changes
 * its active tab; with floating previews off, the panel opens on the device instead.
 */
export function addAgentDeviceTab(
  threadRef: ScopedThreadRef,
  target: DeviceTabTarget,
  options: { readonly autoShowFloatingPreview: boolean },
): void {
  const { byThreadKey, openDevice, updateDeviceTabs } = useRightPanelStore.getState();
  if (!options.autoShowFloatingPreview) {
    updateDeviceTabs(threadRef, (current) => withAgentDeviceShown(current, target));
    return;
  }
  const { activeSurfaceId, surfaces } = selectThreadRightPanelState(byThreadKey, threadRef);
  // A pop-out hides conversation tabs, so its panel looks closed while it has no other tab. A new
  // tab would open it; opening the panel there adds the floating device instead.
  if (
    activeSurfaceId !== null &&
    surfaces.every(isConversationSurface) &&
    isThreadPoppedOut(threadRef)
  )
    return;
  openDevice(threadRef, target, true);
}

/** Runs right after the user opens the panel, so the floating device is always reachable there. */
export function showFloatingDeviceInOpenedPanel(
  threadRef: ScopedThreadRef,
  inPopout: boolean,
): void {
  const target = floatingDevice(threadRef);
  if (!target) return;
  useRightPanelStore
    .getState()
    .updateDeviceTabs(rightPanelHostRef(threadRef), (current) =>
      withFloatingDeviceInOpenedPanel(
        current,
        target,
        (surface) => !inPopout || !isConversationSurface(surface),
      ),
    );
}

/** Moves the floating device into the panel. False when no device floats, so the picker opens. */
export function openFloatingDeviceInPanel(threadRef: ScopedThreadRef): boolean {
  const target = floatingDevice(threadRef);
  if (!target) return false;
  useRightPanelStore.getState().openDevice(threadRef, target);
  usePreviewMiniPlayerStore.getState().close(rightPanelHostRef(threadRef));
  return true;
}

function withoutEndedDeviceTabs(
  current: ThreadRightPanelState,
  isLive: (target: DeviceTabTarget) => boolean,
): ThreadRightPanelState {
  const ended = current.surfaces.filter(
    (surface) =>
      surface.kind === "device" &&
      surface.automatic === true &&
      surface.target !== undefined &&
      !isLive(surface.target),
  );
  return withoutSurfaces(current, new Set(ended.map((surface) => surface.id)));
}

/** Drops ended automatic device tabs, and returns the threads whose panel changed. */
export function closeEndedDeviceTabs(
  environmentId: EnvironmentId,
  isLive: (threadRef: ScopedThreadRef, target: DeviceTabTarget) => boolean,
): ReadonlyArray<ScopedThreadRef> {
  const { byThreadKey, updateDeviceTabs } = useRightPanelStore.getState();
  return Object.entries(byThreadKey).flatMap(([threadKey, panel]) => {
    const threadRef = parseScopedThreadKey(threadKey);
    if (threadRef?.environmentId !== environmentId) return [];
    const live = (target: DeviceTabTarget) => isLive(threadRef, target);
    if (withoutEndedDeviceTabs(panel, live) === panel) return [];
    updateDeviceTabs(threadRef, (current) => withoutEndedDeviceTabs(current, live));
    return [threadRef];
  });
}
