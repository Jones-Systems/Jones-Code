import type {
  DesktopJarvisStatusBridge,
  JarvisStatusSnapshot,
} from "@t3tools/contracts/jones/jarvisStatus";

// Keep preload runtime free of `effect` and `@t3tools/contracts` value imports so
// Electron's sandboxed preload bundle stays lightweight and passes verify-preload-bundle.
const PRELOAD_JARVIS_STATUS_CHANNELS = {
  getStatus: "desktop:jarvis:get-status",
  statusChanged: "desktop:jarvis:status-changed",
  control: "desktop:jarvis:control",
} as const;

const AVAILABILITIES = new Set(["connected", "offline", "unsupported"]);
const CAPTURE_STATES = new Set(["starting", "ready", "recording", "busy", "muted", "held", "off"]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isDispatcherTarget(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return isNonEmptyString(record.environmentId) && isNonEmptyString(record.threadId);
}

function isDeliverySnapshot(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  // Main validates the closed delivery code set and target bounds before it broadcasts.
  return (
    typeof record.captureId === "string" &&
    typeof record.code === "string" &&
    typeof record.retryAllowed === "boolean" &&
    (record.dispatcherTarget === undefined || isDispatcherTarget(record.dispatcherTarget))
  );
}

function isJarvisStatusSnapshot(value: unknown): value is JarvisStatusSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.availability !== "string" || !AVAILABILITIES.has(record.availability)) {
    return false;
  }
  return (
    (record.captureState === null ||
      (typeof record.captureState === "string" && CAPTURE_STATES.has(record.captureState))) &&
    (record.activeCaptureId == null || typeof record.activeCaptureId === "string") &&
    (record.lastDelivery == null || isDeliverySnapshot(record.lastDelivery)) &&
    (record.missedReportAvailable === undefined ||
      typeof record.missedReportAvailable === "boolean")
  );
}

export function createJarvisStatusBridge(
  ipc: Pick<Electron.IpcRenderer, "invoke" | "on" | "removeListener">,
): DesktopJarvisStatusBridge {
  return {
    getStatus: () => ipc.invoke(PRELOAD_JARVIS_STATUS_CHANNELS.getStatus),
    control: (request) => ipc.invoke(PRELOAD_JARVIS_STATUS_CHANNELS.control, request),
    onStatusChanged: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) => {
        if (isJarvisStatusSnapshot(value)) listener(value);
      };
      ipc.on(PRELOAD_JARVIS_STATUS_CHANNELS.statusChanged, handler);
      return () => ipc.removeListener(PRELOAD_JARVIS_STATUS_CHANNELS.statusChanged, handler);
    },
  };
}
