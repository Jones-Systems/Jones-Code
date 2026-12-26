import { DeviceForegroundApp, type DeviceHostSummary } from "@t3tools/contracts/device";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { DeviceHostReady, HostDevice } from "../../device/DeviceHost.ts";

const SIMULATOR_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const APP_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/u;
const APP_TEXT = /^[^/\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]{1,255}$/u;
const MAX_OUTPUT_BYTES = 256 * 1024;
const byName = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const decodeApps = Schema.decodeOption(Schema.fromJsonString(Schema.Array(DeviceForegroundApp)));

// SSH does not cap stdout. Keep the full plist, container paths and tool diagnostics on the Mac.
const listApps = String.raw`
const { execFileSync } = require("node:child_process");
const run = (command, args, input) => execFileSync(command, args, {
  input, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
  timeout: 3000, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024,
});
const text = (value) => {
  if (typeof value !== "string") return;
  const clean = value.normalize("NFC").replace(/\s+/gu, " ").trim();
  if (${APP_TEXT.toString()}.test(clean)) return clean;
};
try {
  // Avoid starting Xcode's first-launch installer if the host changed since discovery.
  run("xcodebuild", ["-checkFirstLaunchStatus"]);
  const plist = run("xcrun", ["simctl", "listapps", process.argv[1]]);
  const records = JSON.parse(run("plutil", ["-convert", "json", "-o", "-", "-"], plist));
  if (!records || typeof records !== "object" || Array.isArray(records)) throw Error();
  const apps = [];
  let invalid = false;
  for (const [id, app] of Object.entries(records)) {
    if (typeof app?.ApplicationType !== "string") throw Error();
    if (app.ApplicationType !== "User") continue;
    if (!${APP_ID.toString()}.test(id) || (app.CFBundleIdentifier != null && app.CFBundleIdentifier !== id)) {
      invalid = true;
      continue;
    }
    const name = text(app.CFBundleDisplayName) ?? text(app.CFBundleName) ?? id;
    const version = text(app.CFBundleShortVersionString) ?? text(app.CFBundleVersion);
    apps.push({ id, name, version });
  }
  if (invalid && !apps.length) throw Error();
  const output = JSON.stringify(apps);
  if (Buffer.byteLength(output) > ${MAX_OUTPUT_BYTES}) throw Error();
  process.stdout.write(output);
} catch {
  process.exitCode = 1;
}
`;

export const readInstalledSimulatorApps = Effect.fn("DeviceService.readInstalledSimulatorApps")(
  function* (
    ready: Pick<DeviceHostReady, "nodePath" | "run">,
    device: HostDevice,
    hostKind: DeviceHostSummary["kind"] | undefined,
  ) {
    if (
      (hostKind !== "local" && hostKind !== "ssh") ||
      device.platform !== "ios" ||
      device.physical ||
      !device.booted ||
      !SIMULATOR_ID.test(device.id)
    ) {
      return null;
    }
    const result = yield* ready.run(ready.nodePath, ["-e", listApps, device.id], {
      timeoutMs: 10_000,
      maxOutputBytes: MAX_OUTPUT_BYTES,
    });
    if (result.code !== 0 || Buffer.byteLength(result.stdout) > MAX_OUTPUT_BYTES) return null;
    const apps = Option.getOrNull(decodeApps(result.stdout));
    if (
      !apps ||
      apps.some(
        (app) =>
          !APP_ID.test(app.id) ||
          (app.name !== undefined && !APP_TEXT.test(app.name)) ||
          (app.version !== undefined && !APP_TEXT.test(app.version)),
      )
    ) {
      return null;
    }
    return apps.toSorted(
      (a, b) => byName.compare(a.name ?? a.id, b.name ?? b.id) || a.id.localeCompare(b.id, "en"),
    );
  },
);
