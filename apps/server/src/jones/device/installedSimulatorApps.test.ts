import * as NodeVM from "node:vm";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { DeviceDetail, DeviceDetailInput } from "@t3tools/contracts/device";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import type * as DeviceHost from "../../device/DeviceHost.ts";
import * as DeviceService from "../../device/DeviceService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { readInstalledSimulatorApps } from "./installedSimulatorApps.ts";

const phone: DeviceHost.HostDevice = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "iPhone",
  version: "iOS 27.0",
  platform: "ios",
  physical: false,
  booted: true,
};
const target = { hostId: "mini", deviceId: phone.id };
const nodePath = "/remote/bin/node";
const decodeInput = Schema.decodeUnknownEffect(DeviceDetailInput);
const decodeDetail = Schema.decodeUnknownEffect(DeviceDetail);
const encodeDetail = Schema.encodeEffect(DeviceDetail);

const serviceWithRunner = (run: DeviceHost.DeviceHostReady["run"]) => {
  const unused = () => Effect.die("Unexpected device operation");
  const ready: DeviceHost.DeviceHostReady = {
    nodePath,
    run,
    hub: { origin: "http://hub.test" },
    helpers: { serveSimAxSettings: null, serveSimCli: null },
    devices: {
      list: Effect.succeed({ devices: [phone], detail: undefined }),
      boot: unused,
      attach: unused,
      shutdown: unused,
      screenshot: unused,
    },
  };
  const host: DeviceHost.DeviceHost["Service"] = {
    id: target.hostId,
    label: "Mini",
    summary: Effect.succeed({
      id: target.hostId,
      label: "Mini",
      kind: "ssh",
      platforms: [{ platform: "ios", available: true }],
      hubInstalled: true,
      agentDeviceInstalled: false,
    }),
    current: Effect.succeed(ready),
    ensureReady: () => Effect.succeed(ready),
    ensureAgentReady: unused,
    platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
    stop: Effect.void,
    stopAgent: Effect.void,
  };
  return DeviceService.makeWithHosts(new Map([[host.id, host]])).pipe(
    Effect.provide(
      Layer.merge(ServerSettings.layerTest({ enableDeviceSupport: true }), NodeCrypto.layer),
    ),
  );
};

it.effect("only an opted-in detail request runs inventory on the resolved SSH host", () =>
  Effect.gen(function* () {
    let reads = 0;
    const service = yield* serviceWithRunner((command, args, options) => {
      if (command === "xcrun") {
        expect(args[1]).not.toBe("listapps");
        return Effect.succeed({ code: 0, stdout: "dark", stderr: "" });
      }
      reads++;
      expect(command).toBe(nodePath);
      expect(args).toEqual(["-e", expect.any(String), phone.id]);
      expect(args[1]).not.toContain(phone.id);
      expect(options?.timeoutMs).toBeGreaterThan(0);
      expect(options?.maxOutputBytes).toBeGreaterThan(0);
      return Effect.succeed(
        reads === 1
          ? { code: 124, stdout: "[]", stderr: "private diagnostic" }
          : { code: 0, stdout: '[{"id":"test.app","name":"Example","version":"2"}]', stderr: "" },
      );
    });
    const plain = yield* service.detail(yield* decodeInput(target));
    expect(yield* decodeDetail(plain)).not.toHaveProperty("installedApps");
    const optedOut = yield* service.detail({ ...target, includeInstalledApps: false });
    expect(optedOut).not.toHaveProperty("installedApps");
    const request = yield* decodeInput({ ...target, includeInstalledApps: true });
    const failed = yield* service.detail(request);
    expect(yield* decodeDetail(failed)).toEqual({
      ...plain,
      readAt: failed.readAt,
      installedApps: null,
    });
    expect(failed.settings.appearance).toBe("dark");
    const retry = yield* service.detail(request);
    expect((yield* decodeDetail(yield* encodeDetail(retry))).installedApps).toEqual([
      { id: "test.app", name: "Example", version: "2" },
    ]);
    const after = yield* service.action({ ...target, type: "launchApp", appId: "test.app" });
    expect(after).not.toHaveProperty("installedApps");
    expect(reads).toBe(2);
  }),
);

const inventory = (records: unknown) => {
  let stdout = "";
  const run: DeviceHost.DeviceHostReady["run"] = (command, args) => {
    const host = {
      argv: [command, ...args.slice(2)],
      exitCode: 0,
      stdout: {
        write: (text: string) => {
          stdout += text;
        },
      },
    };
    const execFileSync = (tool: string, argv: string[], options: { input?: string }) => {
      if (tool === "xcodebuild") return "";
      if (tool === "xcrun") {
        expect(argv).toEqual(["simctl", "listapps", phone.id]);
        return "private plist";
      }
      expect(tool).toBe("plutil");
      expect(argv).toEqual(["-convert", "json", "-o", "-", "-"]);
      expect(options.input).toBe("private plist");
      return JSON.stringify(records);
    };
    NodeVM.runInNewContext(args[1]!, { Buffer, process: host, require: () => ({ execFileSync }) });
    return Effect.succeed({ code: host.exitCode, stdout, stderr: "" });
  };
  return readInstalledSimulatorApps({ nodePath, run }, phone, "local").pipe(
    Effect.map((apps) => ({ apps, stdout })),
  );
};

it.effect("filters private data on the Mac and orders user apps by natural name then id", () =>
  Effect.gen(function* () {
    const user = { ApplicationType: "User", Path: "/private/data", DataContainer: "private" };
    const { apps, stdout } = yield* inventory({
      "system.app": { ApplicationType: "System", CFBundleName: "private" },
      "test.z": { ...user, CFBundleName: "App 2", CFBundleVersion: " 42 " },
      "test.ten": { ...user, CFBundleDisplayName: "App 10", CFBundleVersion: "/private/path" },
      "test.a": {
        ...user,
        CFBundleIdentifier: "test.a",
        CFBundleDisplayName: " App   2 ",
        CFBundleName: "private",
        CFBundleShortVersionString: "1.2",
        CFBundleVersion: "42",
      },
      "test.unnamed": { ...user, CFBundleDisplayName: "/private/path" },
      "-unsafe": user,
      "test.other": { ...user, CFBundleIdentifier: "different.app" },
    });
    expect(stdout).not.toMatch(/private|unsafe|system\.app|test\.other/);
    expect(apps).toEqual([
      { id: "test.a", name: "App 2", version: "1.2" },
      { id: "test.z", name: "App 2", version: "42" },
      { id: "test.ten", name: "App 10" },
      { id: "test.unnamed", name: "test.unnamed" },
    ]);
  }),
);

it.effect("distinguishes an empty inventory from malformed or unsafe results", () =>
  Effect.gen(function* () {
    expect((yield* inventory({ system: { ApplicationType: "System" } })).apps).toEqual([]);
    expect(yield* inventory({ error: "/private/diagnostic" })).toEqual({ apps: null, stdout: "" });
    for (const stdout of ["[", '[{"id":"--flag"}]', '[{"id":"app","name":"/private/file"}]']) {
      const run = () => Effect.succeed({ code: 0, stdout, stderr: "" });
      expect(yield* readInstalledSimulatorApps({ nodePath, run }, phone, "ssh")).toBeNull();
    }
  }),
);

it.effect("never runs inventory for other hosts, devices, or simulator aliases", () =>
  Effect.gen(function* () {
    const ready = { nodePath, run: () => Effect.die("Unexpected inventory command") };
    for (const kind of ["simlock", "eas", undefined] as const) {
      expect(yield* readInstalledSimulatorApps(ready, phone, kind)).toBeNull();
    }
    for (const override of [
      { platform: "android" },
      { physical: true },
      { booted: false },
      { id: "booted" },
    ] as const) {
      const device = { ...phone, ...override };
      expect(yield* readInstalledSimulatorApps(ready, device, "local")).toBeNull();
    }
  }),
);
