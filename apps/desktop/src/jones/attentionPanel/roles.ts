import { markThreadMonitorWindow } from "../threadMonitor/roles.ts";

/**
 * Marks the pop-out panel. The app treats an auxiliary Jones window the way it treats the thread
 * monitor: never a candidate for the main window, and left out of window-wide broadcasts.
 */
export function markAttentionPanelWindow(window: object): void {
  markThreadMonitorWindow(window);
}
