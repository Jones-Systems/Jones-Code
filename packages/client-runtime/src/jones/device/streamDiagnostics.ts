export type StreamTransport = "h264-http" | "h264-websocket" | "webrtc" | "mjpeg";

/** Fixed names only: error messages can carry URLs, and those can carry credentials. */
export type StreamReconnectReason =
  | "decoder-overload"
  | "decoder-error"
  | "stalled"
  | "stream-ended"
  | "network"
  | "webrtc";
export type StreamFallback = "to-mjpeg" | "to-webrtc";

export interface StreamDiagnosticsSnapshot {
  readonly transport: StreamTransport | null;
  /** Null where the browser owns the video and does not report it: WebRTC and MJPEG. */
  readonly receivedFps: number | null;
  readonly bitsPerSecond: number | null;
  readonly decodeQueue: number | null;
  readonly droppedFrames: number | null;
  /** Null for MJPEG, which the browser paints itself. */
  readonly paintedFps: number | null;
  readonly frameGapMs: { readonly p50: number; readonly p95: number; readonly max: number } | null;
  readonly size: { readonly width: number; readonly height: number } | null;
  readonly fallbacks: Readonly<Partial<Record<StreamFallback, number>>>;
  readonly reconnects: Readonly<Partial<Record<StreamReconnectReason, number>>>;
}

const DIAGNOSTICS_WINDOW_MS = 5_000;
// Bounds memory if nothing reads the recorder: more than a full window at 120 fps.
const MAX_SAMPLES = 1_000;

/**
 * Counts what a device stream does, in memory, from the moment it is attached. Rates and frame
 * gaps cover the last few seconds; drops, fallbacks and reconnects are totals.
 */
export function createStreamDiagnostics(now: () => number = () => performance.now()) {
  const startedAt = now();
  let transport: () => StreamTransport | null = () => null;
  let received: Array<{ readonly at: number; readonly bytes: number }> = [];
  let painted: number[] = [];
  let decodeQueue = 0;
  let droppedFrames = 0;
  let size: StreamDiagnosticsSnapshot["size"] = null;
  const fallbacks: Partial<Record<StreamFallback, number>> = {};
  const reconnects: Partial<Record<StreamReconnectReason, number>> = {};

  return {
    attach(current: () => StreamTransport | null) {
      transport = current;
    },
    received(bytes: number, queued: number) {
      received.push({ at: now(), bytes });
      if (received.length > 2 * MAX_SAMPLES) received = received.slice(-MAX_SAMPLES);
      decodeQueue = queued;
    },
    painted(width: number, height: number) {
      painted.push(now());
      if (painted.length > 2 * MAX_SAMPLES) painted = painted.slice(-MAX_SAMPLES);
      if (size?.width !== width || size.height !== height) size = { width, height };
    },
    dropped(frames: number) {
      droppedFrames += frames;
    },
    fellBack(to: StreamFallback) {
      fallbacks[to] = (fallbacks[to] ?? 0) + 1;
    },
    reconnected(reason: StreamReconnectReason) {
      reconnects[reason] = (reconnects[reason] ?? 0) + 1;
    },
    snapshot(): StreamDiagnosticsSnapshot {
      const at = now();
      const since = at - DIAGNOSTICS_WINDOW_MS;
      const seconds = Math.max(1, Math.min(DIAGNOSTICS_WINDOW_MS, at - startedAt) / 1_000);
      received = received.filter((sample) => sample.at > since);
      painted = painted.filter((time) => time > since);
      const gaps = painted
        .slice(1)
        .map((time, index) => time - painted[index]!)
        .sort((a, b) => a - b);
      const percentile = (share: number) => gaps[Math.ceil(gaps.length * share) - 1]!;
      const current = transport();
      const decoded = current === "h264-http" || current === "h264-websocket";
      const canvas = current !== "mjpeg";
      return {
        transport: current,
        receivedFps: decoded ? received.length / seconds : null,
        bitsPerSecond: decoded
          ? (received.reduce((total, sample) => total + sample.bytes, 0) * 8) / seconds
          : null,
        decodeQueue: decoded ? decodeQueue : null,
        droppedFrames: decoded ? droppedFrames : null,
        paintedFps: canvas ? painted.length / seconds : null,
        frameGapMs:
          canvas && gaps.length > 0
            ? { p50: percentile(0.5), p95: percentile(0.95), max: gaps.at(-1)! }
            : null,
        size: canvas ? size : null,
        fallbacks: { ...fallbacks },
        reconnects: { ...reconnects },
      };
    },
  };
}

export type StreamDiagnostics = ReturnType<typeof createStreamDiagnostics>;
