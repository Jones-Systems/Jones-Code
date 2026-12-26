/** Abort reason for a video request the client dropped because its own decoder fell behind. */
export const DECODER_OVERLOAD = new Error("The device video decoder fell behind.");
export const DEVICE_STREAM_FIRST_FRAME_TIMEOUT_MS = 15_000;

const DECODER_RECOVERY_INTERVAL_MS = 1_000;

/**
 * Spaces out the video requests that follow a decoder overload. The connection is healthy, so the
 * first one reopens at once for a fresh keyframe. Starts stay at least an interval apart, so a
 * decoder that cannot keep up does not turn that into a tight reconnect loop.
 */
export function createDecoderRecovery(now: () => number = () => performance.now()) {
  let lastStart = -Infinity;
  return {
    /** Reserves the next start and returns how long to wait for it. */
    nextDelayMs(): number {
      const at = now();
      lastStart = Math.max(at, lastStart + DECODER_RECOVERY_INTERVAL_MS);
      return lastStart - at;
    },
  };
}
