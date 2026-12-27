import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import { formatBytes } from "../formatBytes.ts";

export function jonesDownloadProgressParts(state: JonesUpdateState | null | undefined) {
  const progress = state?.downloadProgress;
  if (state?.phase !== "downloading" || state.capability.downloadProgress !== 1 || !progress)
    return undefined;
  return {
    received: formatBytes(progress.receivedBytes),
    total: progress.totalBytes === undefined ? undefined : formatBytes(progress.totalBytes),
    rate: formatBytes(progress.bytesPerSecond),
    stalled: progress.stalled,
  };
}

/** Startup fallback text that works before the renderer and its message catalogs load. */
export function jonesDownloadProgressSourceText(state: JonesUpdateState | null | undefined) {
  const parts = jonesDownloadProgressParts(state);
  if (!parts) return undefined;
  const { received, total, rate, stalled } = parts;
  const amount = total === undefined ? `${received} received` : `${received} of ${total}`;
  return stalled ? `${amount} · No data for 30+ seconds` : `${amount}, ${rate}/s`;
}
