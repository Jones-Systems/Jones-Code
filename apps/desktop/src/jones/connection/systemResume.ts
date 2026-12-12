import type { DesktopBridge } from "@t3tools/contracts";

export const SYSTEM_RESUME_CHANNEL = "desktop:system-resume";

// Wakeup streams are cold. Share one IPC subscription across all the renderer consumers.
export function createSystemResumeSubscription(
  ipc: Pick<Electron.IpcRenderer, "on" | "removeListener">,
): NonNullable<DesktopBridge["onSystemResume"]> {
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return (listener) => {
    const handle = () => listener();
    if (listeners.size === 0) ipc.on(SYSTEM_RESUME_CHANNEL, notify);
    listeners.add(handle);
    return () => {
      if (listeners.delete(handle) && listeners.size === 0) {
        ipc.removeListener(SYSTEM_RESUME_CHANNEL, notify);
      }
    };
  };
}
