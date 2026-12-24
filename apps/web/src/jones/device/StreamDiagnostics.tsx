// oxlint-disable t3code/no-untranslated-copy -- Diagnostic labels quoted in reports; they stay English.
import type { DeviceStreamClient } from "@t3tools/client-runtime/device/stream";
import {
  createStreamDiagnostics,
  type StreamDiagnosticsSnapshot,
  type StreamTransport,
} from "@t3tools/client-runtime/jones/device/stream-diagnostics";
import * as Schema from "effect/Schema";
import { useEffect, useState } from "react";

import { useLocalStorage } from "~/hooks/useLocalStorage";

const STREAM_DIAGNOSTICS_STORAGE_KEY = "jones-code:device-stream-diagnostics";
const REFRESH_MS = 1_000;

const TRANSPORTS: Record<StreamTransport, string> = {
  "h264-http": "H.264 over HTTP",
  "h264-websocket": "H.264 over WebSocket",
  webrtc: "WebRTC",
  mjpeg: "MJPEG",
};

/** Off unless this browser turned it on in the device Tools panel. */
export function useStreamDiagnosticsSetting() {
  return useLocalStorage(STREAM_DIAGNOSTICS_STORAGE_KEY, false, Schema.Boolean);
}

interface OverlayProps {
  readonly stream: DeviceStreamClient | null;
  readonly route: "direct" | "proxy" | null;
}

export function StreamDiagnosticsOverlay(props: OverlayProps) {
  const [enabled] = useStreamDiagnosticsSetting();
  return enabled ? <Overlay {...props} /> : null;
}

const count = (value: number | null) => (value === null ? "not available" : value.toFixed(0));
const tally = (counts: Readonly<Record<string, number>>) =>
  Object.entries(counts)
    .map(([name, times]) => `${name} ×${times}`)
    .join(", ") || "none";

function streamDiagnosticsRows(
  snapshot: StreamDiagnosticsSnapshot,
  route: OverlayProps["route"],
): ReadonlyArray<readonly [string, string]> {
  const { transport, size, frameGapMs, bitsPerSecond } = snapshot;
  return [
    [
      "Transport",
      transport
        ? `${TRANSPORTS[transport]}${route ? (route === "direct" ? ", direct" : ", through server") : ""}`
        : "not connected",
    ],
    ["Video size", size ? `${size.width} × ${size.height}` : "not available"],
    ["Received FPS", count(snapshot.receivedFps)],
    ["Painted FPS", count(snapshot.paintedFps)],
    [
      "Bitrate",
      bitsPerSecond === null ? "not available" : `${(bitsPerSecond / 1_000_000).toFixed(2)} Mbps`,
    ],
    ["Decode queue", count(snapshot.decodeQueue)],
    [
      "Frame gap p50 / p95 / max",
      frameGapMs
        ? `${count(frameGapMs.p50)} / ${count(frameGapMs.p95)} / ${count(frameGapMs.max)} ms`
        : "not available",
    ],
    ["Dropped frames", count(snapshot.droppedFrames)],
    ["Fallbacks", tally(snapshot.fallbacks)],
    ["Reconnects", tally(snapshot.reconnects)],
  ];
}

function Overlay({ stream, route }: OverlayProps) {
  // One recorder for the overlay's lifetime, so totals survive a change of route.
  const [recorder] = useState(() => createStreamDiagnostics());
  const [snapshot, setSnapshot] = useState(() => recorder.snapshot());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Records the live stream while shown and samples it once a second.
  useEffect(() => {
    stream?.setDiagnostics(recorder);
    const timer = setInterval(() => setSnapshot(recorder.snapshot()), REFRESH_MS);
    return () => {
      clearInterval(timer);
      stream?.setDiagnostics(null);
    };
  }, [stream, recorder]);
  return (
    <dl
      aria-label="Stream diagnostics"
      className="pointer-events-none absolute bottom-2 left-2 z-20 grid grid-cols-[auto_auto] gap-x-3 rounded-md bg-background/85 px-2 py-1 font-mono text-3xs text-muted-foreground"
    >
      {streamDiagnosticsRows(snapshot, route).map(([label, value]) => (
        <div key={label} className="contents">
          <dt>{label}</dt>
          <dd className="text-foreground">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
