import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { DeviceHostReady, HostDevice } from "../../device/DeviceHost.ts";

const SIMCTL_TIMEOUT_MS = 10_000;
// An SSH host's platform report can predate an Xcode update, and simctl can start first-launch
// installation itself, so check setup right before running it.
const LIST_AVAILABLE_SIMULATORS = `xcodebuild -checkFirstLaunchStatus >/dev/null 2>&1 </dev/null || exit 1
exec xcrun simctl list devices available --json`;
const IOS_RUNTIME = "com.apple.CoreSimulator.SimRuntime.iOS-";

const decodeSimctlDevices = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      devices: Schema.Record(
        Schema.String,
        Schema.Array(
          Schema.Struct({
            udid: Schema.String,
            name: Schema.String,
            state: Schema.String,
            isAvailable: Schema.optional(Schema.Boolean),
          }),
        ),
      ),
    }),
  ),
);

/**
 * The available iOS simulators a hub listing leaves out. expo-device-hub 0.26.1 drops every
 * simulator that has never been booted, without reporting an error. A failure returns only a
 * warning, so the hub's own listing stays usable.
 */
export const listUnlistedSimulators = Effect.fn("listUnlistedSimulators")(function* (
  run: DeviceHostReady["run"],
  listed: ReadonlyArray<Pick<HostDevice, "id">>,
) {
  const result = yield* run("sh", ["-c", LIST_AVAILABLE_SIMULATORS], {
    timeoutMs: SIMCTL_TIMEOUT_MS,
  });
  const decoded = result.code === 0 ? decodeSimctlDevices(result.stdout) : Option.none();
  if (Option.isNone(decoded)) {
    return {
      devices: [],
      warning: `Could not check for iOS simulators that have never been booted (xcrun simctl list, exit code ${result.code}). Other devices remain available.`,
    };
  }
  const known = new Set(listed.map((device) => device.id));
  const devices = Object.entries(decoded.value.devices).flatMap(([runtime, simulators]) =>
    runtime.startsWith(IOS_RUNTIME)
      ? simulators
          .filter((simulator) => simulator.isAvailable === true && !known.has(simulator.udid))
          .map((simulator): HostDevice => ({
            id: simulator.udid,
            name: simulator.name || "Simulator",
            // The version text the hub derives from the same identifier.
            version: `iOS ${runtime.slice(IOS_RUNTIME.length).replaceAll("-", ".")}`,
            platform: "ios",
            booted: simulator.state.toLowerCase() === "booted",
            physical: false,
          }))
      : [],
  );
  return { devices, warning: undefined };
});
