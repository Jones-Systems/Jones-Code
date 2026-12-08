import type { DesktopJarvisStatusBridge, JarvisStatusSnapshot } from "@t3tools/contracts";

// Keep preload runtime free of `effect` and `@t3tools/contracts` value imports so
// Electron's sandboxed preload bundle stays lightweight and passes verify-preload-bundle.
const PRELOAD_JARVIS_STATUS_CHANNELS = {
  getStatus: "desktop:jarvis:get-status",
  statusChanged: "desktop:jarvis:status-changed",
} as const;

const AVAILABILITIES = new Set(["connected", "offline", "unsupported"]);
const CAPTURE_STATES = new Set(["starting", "ready", "recording", "busy", "muted", "held", "off"]);

function isJarvisStatusSnapshot(value: unknown): value is JarvisStatusSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.availability !== "string" || !AVAILABILITIES.has(record.availability)) {
    return false;
  }
  return (
    record.captureState === null ||
    (typeof record.captureState === "string" && CAPTURE_STATES.has(record.captureState))
  );
}

export function createJarvisStatusBridge(
  ipc: Pick<Electron.IpcRenderer, "invoke" | "on" | "removeListener">,
): DesktopJarvisStatusBridge {
  return {
    getStatus: () => ipc.invoke(PRELOAD_JARVIS_STATUS_CHANNELS.getStatus),
    onStatusChanged: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) => {
        if (isJarvisStatusSnapshot(value)) listener(value);
      };
      ipc.on(PRELOAD_JARVIS_STATUS_CHANNELS.statusChanged, handler);
      return () => ipc.removeListener(PRELOAD_JARVIS_STATUS_CHANNELS.statusChanged, handler);
    },
  };
}
