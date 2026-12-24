import type { DeviceTabTarget, RightPanelSurface, ThreadRightPanelState } from "~/rightPanelStore";

type DeviceSurface = Extract<RightPanelSurface, { kind: "device" }>;

export const deviceSurfaceId = (target: Pick<DeviceTabTarget, "hostId" | "deviceId">) =>
  `device:${encodeURIComponent(target.hostId)}:${encodeURIComponent(target.deviceId)}` as const;

/**
 * Adds a tab for a device nobody asked the panel for. It never opens the panel, moves the active
 * tab or restores a tab the user closed. With no active tab, as on the launcher, it becomes active.
 */
export function withAutomaticDeviceTab(
  current: ThreadRightPanelState,
  target: DeviceTabTarget,
): ThreadRightPanelState {
  const id = deviceSurfaceId(target);
  if (current.dismissedDeviceSurfaceIds?.includes(id)) return current;
  const exists = current.surfaces.some((surface) => surface.id === id);
  const hasActive = current.surfaces.some((surface) => surface.id === current.activeSurfaceId);
  if (exists && hasActive) return current;
  const surface: DeviceSurface = { id, kind: "device", target, automatic: true };
  return {
    ...current,
    surfaces: exists ? current.surfaces : [...current.surfaces, surface],
    activeSurfaceId: hasActive ? current.activeSurfaceId : id,
  };
}

/**
 * Opens the panel on a device an agent opened, for users who turned floating previews off. A
 * device that already has a tab, or whose tab the user closed, changes nothing.
 */
export function withAgentDeviceShown(
  current: ThreadRightPanelState,
  target: DeviceTabTarget,
): ThreadRightPanelState {
  const id = deviceSurfaceId(target);
  if (current.dismissedDeviceSurfaceIds?.includes(id)) return current;
  if (current.surfaces.some((surface) => surface.id === id)) return current;
  const surface: DeviceSurface = { id, kind: "device", target, automatic: true };
  // An open device picker tab becomes the device, as when the user picks one there.
  const hasPicker = current.surfaces.some((entry) => entry.id === "device");
  return {
    ...current,
    isOpen: true,
    surfaces: hasPicker
      ? current.surfaces.map((entry) => (entry.id === "device" ? surface : entry))
      : [...current.surfaces, surface],
    activeSurfaceId: id,
  };
}

/**
 * The panel the user just opened while a device floats: on that device when it has no other tab,
 * even one the user closed before, and otherwise on the user's tab with the device beside it.
 */
export function withFloatingDeviceInOpenedPanel(
  current: ThreadRightPanelState,
  target: DeviceTabTarget,
  isShown: (surface: RightPanelSurface) => boolean,
): ThreadRightPanelState {
  const id = deviceSurfaceId(target);
  if (current.surfaces.some((surface) => surface.id !== id && isShown(surface))) {
    return withAutomaticDeviceTab(current, target);
  }
  const restored = {
    ...current,
    dismissedDeviceSurfaceIds: (current.dismissedDeviceSurfaceIds ?? []).filter(
      (entry) => entry !== id,
    ),
  };
  return { ...withAutomaticDeviceTab(restored, target), isOpen: true, activeSurfaceId: id };
}

/** Drops automatic tabs whose device session ended, and closes a panel they leave empty. */
export function withoutEndedDeviceTabs(
  current: ThreadRightPanelState,
  isLive: (target: DeviceTabTarget) => boolean,
): ThreadRightPanelState {
  const kept = (surface: RightPanelSurface) =>
    surface.kind !== "device" ||
    surface.automatic !== true ||
    surface.target === undefined ||
    isLive(surface.target);
  const surfaces = current.surfaces.filter(kept);
  if (surfaces.length === current.surfaces.length) return current;
  const activeIndex = current.surfaces.findIndex(
    (surface) => surface.id === current.activeSurfaceId,
  );
  const active = current.surfaces[activeIndex];
  const fallbackIndex = current.surfaces.slice(0, Math.max(activeIndex, 0)).filter(kept).length;
  return {
    ...current,
    isOpen: surfaces.length > 0 && current.isOpen,
    surfaces,
    activeSurfaceId:
      active && !kept(active)
        ? (surfaces[Math.min(fallbackIndex, surfaces.length - 1)]?.id ?? null)
        : current.activeSurfaceId,
  };
}

/** A device tab the user opened themselves stays after its session ends. */
export function asUserOpenedDeviceTab(surface: RightPanelSurface): RightPanelSurface {
  if (surface.kind !== "device" || surface.automatic === undefined) return surface;
  const { automatic: _automatic, ...rest } = surface;
  return rest;
}
