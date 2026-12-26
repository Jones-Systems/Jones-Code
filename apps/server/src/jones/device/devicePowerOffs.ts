import type { DeviceHostId } from "@t3tools/contracts/device";
import * as Effect from "effect/Effect";

const deviceKey = (hostId: DeviceHostId, deviceId: string) => `${hostId}\u0000${deviceId}`;

/**
 * Power-offs in flight, and those each opening device has overlapped. An open that read the
 * device list before a power-off finished must not register a session on the device it ended.
 */
export const makeDevicePowerOffs = () => {
  const active = new Map<string, number>();
  const watches = new Set<Set<string>>();

  /** Runs a power-off. `deviceIds` are the ids the device is listed under, on and off. */
  const track = <A, E, R>(
    hostId: DeviceHostId,
    deviceIds: ReadonlyArray<string>,
    powerOff: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => {
    const keys = [...new Set(deviceIds)].map((id) => deviceKey(hostId, id));
    return Effect.acquireUseRelease(
      Effect.sync(() => {
        for (const key of keys) {
          active.set(key, (active.get(key) ?? 0) + 1);
          for (const seen of watches) seen.add(key);
        }
      }),
      () => powerOff,
      // A failed or interrupted power-off must not keep the device from opening again.
      () =>
        Effect.sync(() => {
          for (const key of keys) {
            const left = (active.get(key) ?? 1) - 1;
            if (left > 0) active.set(key, left);
            else active.delete(key);
          }
        }),
    );
  };

  /** Start before listing devices. The check is true once a power-off overlaps the watch. */
  const watch = (hostId: DeviceHostId) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const seen = new Set(active.keys());
        watches.add(seen);
        return seen;
      }),
      (seen) => Effect.sync(() => void watches.delete(seen)),
    ).pipe(Effect.map((seen) => (deviceId: string) => seen.has(deviceKey(hostId, deviceId))));

  return { track, watch };
};
