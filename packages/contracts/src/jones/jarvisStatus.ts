import * as Schema from "effect/Schema";

export const DESKTOP_JARVIS_STATUS_CHANNELS = {
  getStatus: "desktop:jarvis:get-status",
  statusChanged: "desktop:jarvis:status-changed",
} as const;

export const JARVIS_CAPTURE_STATES = [
  "starting",
  "ready",
  "recording",
  "busy",
  "muted",
  "held",
  "off",
] as const;

export const JarvisCaptureStateSchema = Schema.Literals(JARVIS_CAPTURE_STATES);
export type JarvisCaptureState = typeof JarvisCaptureStateSchema.Type;

export const JarvisAvailabilitySchema = Schema.Literals(["connected", "offline", "unsupported"]);
export type JarvisAvailability = typeof JarvisAvailabilitySchema.Type;

export const JarvisStatusSnapshotSchema = Schema.Struct({
  availability: JarvisAvailabilitySchema,
  captureState: Schema.NullOr(JarvisCaptureStateSchema),
});
export type JarvisStatusSnapshot = typeof JarvisStatusSnapshotSchema.Type;

export type JarvisPillState = "off" | "ready" | "recording";

export function resolveJarvisPillState(status: JarvisStatusSnapshot | null): JarvisPillState {
  if (status === null || status.availability !== "connected") return "off";
  if (status.captureState === "recording") return "recording";
  if (status.captureState === "ready" || status.captureState === "busy") return "ready";
  return "off";
}

export interface DesktopJarvisStatusBridge {
  getStatus: () => Promise<JarvisStatusSnapshot>;
  onStatusChanged: (listener: (status: JarvisStatusSnapshot) => void) => () => void;
}
