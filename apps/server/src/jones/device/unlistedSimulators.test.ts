import { describe, expect, it } from "@effect/vitest";
import { LOCAL_DEVICE_HOST_ID } from "@t3tools/contracts/device";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import type { DeviceHostReady } from "../../device/DeviceHost.ts";
import { makeDeviceHubOperations } from "../../device/DeviceHubOperations.ts";

const LISTED = "00000000-0000-4000-8000-000000000001";
const NEVER_BOOTED = "00000000-0000-4000-8000-000000000002";
const hubSimulator = {
  id: LISTED,
  name: "iPhone 17",
  version: "iOS 26.4",
  platform: "ios",
  booted: true,
  physical: false,
};
const simulator = (udid: string, name: string, overrides: object = {}) => ({
  udid,
  name,
  state: "Shutdown",
  isAvailable: true,
  ...overrides,
});
const simctlOutput = JSON.stringify({
  devices: {
    "com.apple.CoreSimulator.SimRuntime.iOS-26-4": [
      simulator(LISTED, "iPhone 17", { state: "Booted" }),
      simulator(NEVER_BOOTED, "iPhone 17 Pro"),
      simulator("removed-runtime", "iPhone Duo", { isAvailable: false }),
    ],
    "com.apple.CoreSimulator.SimRuntime.watchOS-26-4": [simulator("watch", "Apple Watch")],
  },
});

const fixture = (
  options: {
    readonly result?: { readonly code: number; readonly stdout: string };
    readonly iosAvailable?: boolean;
    readonly hub?: object;
  } = {},
) => {
  const scripts: Array<{ script: string | undefined; timeoutMs: number | undefined }> = [];
  const requests: Array<{ path: string; body: unknown }> = [];
  const run: DeviceHostReady["run"] = (command, args, runOptions) =>
    Effect.sync(() => {
      expect(command).toBe("sh");
      scripts.push({ script: args[1], timeoutMs: runOptions?.timeoutMs });
      return { stderr: "", ...(options.result ?? { code: 0, stdout: simctlOutput }) };
    });
  const operations = makeDeviceHubOperations({
    hostId: LOCAL_DEVICE_HOST_ID,
    origin: "http://device.test",
    http: HttpClient.make((request) =>
      Effect.sync(() => {
        const path = new URL(request.url).pathname;
        if (path === "/api/devices") {
          return HttpClientResponse.fromWeb(
            request,
            Response.json(options.hub ?? { simulators: [hubSimulator], emulators: [] }),
          );
        }
        requests.push({
          path,
          body:
            request.body._tag === "Uint8Array"
              ? JSON.parse(new TextDecoder().decode(request.body.body))
              : undefined,
        });
        return HttpClientResponse.fromWeb(request, Response.json({ ok: true }));
      }),
    ),
    run,
    platformAvailable: (platform) =>
      Effect.succeed(platform === "ios" && (options.iosAvailable ?? true)),
  });
  return { operations, scripts, requests };
};

describe("simulators the hub leaves out", () => {
  it.effect("lists a never-booted simulator once and boots it by its UDID", () =>
    Effect.gen(function* () {
      const { operations, scripts, requests } = fixture();
      const listed = yield* operations.list;
      const added = {
        id: NEVER_BOOTED,
        name: "iPhone 17 Pro",
        version: "iOS 26.4",
        platform: "ios" as const,
        booted: false,
        physical: false,
      };
      expect(listed.devices).toEqual([hubSimulator, added]);
      expect(listed.detail).toBeUndefined();
      expect(scripts).toHaveLength(1);
      // The setup check must gate simctl, which can start Xcode's installer.
      expect(scripts[0]?.script).toMatch(/^xcodebuild -checkFirstLaunchStatus .*\|\| exit 1\n/);
      expect(scripts[0]?.timeoutMs).toBe(10_000);

      expect(yield* operations.boot(added)).toBe(NEVER_BOOTED);
      expect(requests).toEqual([
        {
          path: "/api/devices/boot",
          body: { platform: "ios", id: NEVER_BOOTED, name: "iPhone 17 Pro" },
        },
        { path: "/vendor/serve-sim/grid/api/start", body: { udid: NEVER_BOOTED } },
      ]);
    }),
  );

  it.effect.each([
    { failure: "times out", result: { code: 124, stdout: "" } },
    { failure: "returns invalid JSON", result: { code: 0, stdout: "{" } },
  ])("keeps the hub's list and says what is missing when simctl $failure", ({ result }) =>
    Effect.gen(function* () {
      const listed = yield* fixture({ result }).operations.list;
      expect(listed.devices).toEqual([hubSimulator]);
      expect(listed.detail).toContain("never been booted");
      // Marking iOS incomplete would discard the hub's simulators.
      expect(listed.incompletePlatforms).toBeUndefined();
    }),
  );

  it.effect("does not run simctl without iOS support or after the hub's own simctl failed", () =>
    Effect.gen(function* () {
      const unavailable = fixture({ iosAvailable: false });
      yield* unavailable.operations.list;
      expect(unavailable.scripts).toEqual([]);
      const failed = fixture({
        hub: {
          simulators: [],
          emulators: [],
          errors: [{ message: "[apple-utils] Failed to run `xcrun simctl list devices --json`:" }],
        },
      });
      expect((yield* failed.operations.list).incompletePlatforms).toEqual(["ios"]);
      expect(failed.scripts).toEqual([]);
    }),
  );
});
