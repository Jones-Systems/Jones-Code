// oxlint-disable effecttsgo/node-builtin-import -- Reads the upstream entry source to pin its Jones hook.
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

import { isJonesPreviewUpdateTarget } from "./previewUpdateTarget.ts";

const eligible = {
  platform: "darwin",
  isPackaged: true,
  isDevelopment: false,
  mockUpdates: false,
  appVersion: "0.1.13-preview.20261130.46517192404.1",
} as const;

describe("isJonesPreviewUpdateTarget", () => {
  it.each([
    { name: "a packaged macOS preview with run and attempt", input: eligible, expected: true },
    {
      name: "a packaged macOS preview with a two-segment suffix",
      input: { ...eligible, appVersion: "0.1.13-preview.20261130.46517192404" },
      expected: true,
    },
    { name: "linux", input: { ...eligible, platform: "linux" as const }, expected: false },
    { name: "windows", input: { ...eligible, platform: "win32" as const }, expected: false },
    { name: "an unpackaged app", input: { ...eligible, isPackaged: false }, expected: false },
    { name: "a development app", input: { ...eligible, isDevelopment: true }, expected: false },
    { name: "mock updates", input: { ...eligible, mockUpdates: true }, expected: false },
    {
      name: "a stable version",
      input: { ...eligible, appVersion: "0.1.13" },
      expected: false,
    },
    {
      name: "a preview version without a build date",
      input: { ...eligible, appVersion: "0.1.13-preview.1" },
      expected: false,
    },
    {
      name: "a preview version with a trailing suffix",
      input: { ...eligible, appVersion: "0.1.13-preview.20261130.46517192404.1-rc.1" },
      expected: false,
    },
  ])("is $expected for $name", ({ input, expected }) => {
    expect(isJonesPreviewUpdateTarget(input)).toBe(expected);
  });
});

describe("desktop update entry", () => {
  it("takes the Jones preview path before any Electron updater setup", () => {
    const source = NodeFS.readFileSync(
      new URL("../../updates/DesktopUpdates.ts", import.meta.url),
      "utf8",
    );
    // The predicate cases above cannot see a sync that drops or bypasses the call.
    const hook = /if \(\s*isJonesPreviewUpdateTarget\(/.exec(source);
    expect(hook).not.toBeNull();
    const electronSetup = /yield\* electronUpdater\./.exec(source);
    expect(electronSetup).not.toBeNull();
    expect(hook!.index).toBeLessThan(electronSetup!.index);
    expect(source).toMatch(/return yield\* makeJonesDesktopUpdates\(/);
  });
});
