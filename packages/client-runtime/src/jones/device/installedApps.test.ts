import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DeviceDetail, DeviceSession, DeviceSummary } from "@t3tools/contracts/device";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource } from "gt-i18n";
import { expect, it, vi } from "vite-plus/test";

import { createInstalledAppMenu, installedAppTarget } from "./installedApps.ts";

const environmentId = EnvironmentId.make("remote");
const session: DeviceSession = {
  hostId: "mini",
  deviceId: "phone",
  threadId: ThreadId.make("thread"),
  platform: "ios",
  openedAt: "2026-12-01T00:00:00Z",
};
const device: DeviceSummary = {
  hostId: session.hostId,
  id: session.deviceId,
  platform: "ios",
  name: "Phone",
  version: "iOS",
  physical: false,
  booted: true,
};
const host = {
  id: session.hostId,
  label: "Mini",
  kind: "ssh" as const,
  hubInstalled: true,
  agentDeviceInstalled: true,
  platforms: [],
};
const state = { hosts: [host], devices: [device] };
const target = installedAppTarget(environmentId, session, state)!;
const baseline: DeviceDetail = {
  hostId: session.hostId,
  deviceId: session.deviceId,
  settings: {},
  foregroundApp: { id: "app.one" },
  readAt: session.openedAt,
};
const inventory = AsyncResult.success({
  ...baseline,
  installedApps: [
    { id: "app.one", name: "Form" },
    { id: "app.two", name: "Form" },
    { id: "app.three" },
  ],
});

function setup() {
  type Options = Parameters<typeof createInstalledAppMenu>[0];
  const detail = vi.fn<Options["detail"]>().mockResolvedValue(inventory);
  const action = vi.fn<Options["action"]>().mockResolvedValue(AsyncResult.success(baseline));
  const choose = vi.fn<Options["choose"]>();
  const progress = vi.fn<Options["progress"]>();
  const alert = vi.fn<Options["alert"]>();
  const menu = createInstalledAppMenu({ detail, action, choose, progress, alert });
  const unbind = menu.bind(target.key);
  return { menu, unbind, detail, action, choose, progress, alert };
}

it("offers the menu only for iOS simulators on the owning machine host", () => {
  expect(installedAppTarget(environmentId, { ...session, platform: "android" }, state)).toBeNull();
  expect(
    installedAppTarget(environmentId, session, {
      ...state,
      devices: [
        { ...device, hostId: "other" },
        { ...device, physical: true },
      ],
    }),
  ).toBeNull();
  expect(
    installedAppTarget(environmentId, session, {
      ...state,
      hosts: [{ ...host, kind: "simlock" }],
    }),
  ).toBeNull();
});

it("reads only when opened, disambiguates names and sends exactly one launch to the chosen target", async () => {
  const { menu, detail, choose, action, progress } = setup();
  expect(detail).not.toHaveBeenCalled();
  await menu.open(target, mSource);
  expect(detail.mock.calls[0]?.[0]).toEqual({
    environmentId,
    input: { hostId: "mini", deviceId: "phone", includeInstalledApps: true },
  });
  const [, choices, select] = choose.mock.calls[0]!;
  expect(choices).toEqual([
    { title: "Form · app.one", selected: true },
    { title: "Form · app.two", selected: false },
    { title: "app.three", selected: false },
  ]);
  await Promise.all([select(1), select(0)]);
  expect(action.mock.calls.map(([request]) => request)).toEqual([
    {
      environmentId,
      input: { hostId: "mini", deviceId: "phone", type: "launchApp", appId: "app.two" },
    },
  ]);
  expect(detail).toHaveBeenCalledTimes(1);
  expect(progress.mock.calls.flat()).toEqual(["Loading apps…", null, "Opening app…", null]);
});

it("refreshes on each open and distinguishes legacy, unavailable, empty and failed reads", async () => {
  const { menu, detail, choose, alert } = setup();
  detail
    .mockResolvedValueOnce(AsyncResult.success(baseline))
    .mockResolvedValueOnce(AsyncResult.success({ ...baseline, installedApps: null }))
    .mockResolvedValueOnce(AsyncResult.success({ ...baseline, installedApps: [] }))
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail("Offline")));
  for (let i = 0; i < 4; ++i) await menu.open(target, mSource);
  expect(choose).not.toHaveBeenCalled();
  expect(alert.mock.calls.map(([, message]) => message)).toEqual([
    "This server doesn’t list installed apps.",
    "Installed apps are unavailable.",
    "No user apps installed.",
    "Offline",
  ]);
});

it("does not replay a cancelled choice or a failed launch", async () => {
  const { menu, action, choose, alert } = setup();
  await menu.open(target, mSource);
  const cancel = choose.mock.calls[0]![2];
  await cancel(-1);
  await cancel(0);
  expect(action).not.toHaveBeenCalled();
  action.mockResolvedValueOnce(AsyncResult.failure(Cause.fail("Disconnected")));
  await menu.open(target, mSource);
  const select = choose.mock.calls[1]![2];
  await select(0);
  await select(0);
  expect(action).toHaveBeenCalledTimes(1);
  expect(alert).toHaveBeenCalledExactlyOnceWith("Could not open app", "Disconnected");
});

it("discards a late read and native selection after switching away and back", async () => {
  const { menu, detail, choose, action, unbind } = setup();
  const late = Promise.withResolvers<typeof inventory>();
  detail.mockReturnValueOnce(late.promise);
  const reading = menu.open(target, mSource);
  await menu.open(target, mSource);
  expect(detail).toHaveBeenCalledTimes(1);
  unbind();
  expect(detail.mock.calls[0]![1].signal.aborted).toBe(true);
  const other = installedAppTarget(EnvironmentId.make("other"), session, state)!;
  const leaveOther = menu.bind(other.key);
  await menu.open(target, mSource);
  await menu.open(other, mSource);
  late.resolve(inventory);
  await reading;
  expect(choose).toHaveBeenCalledTimes(1);
  leaveOther();
  menu.bind(target.key);
  await choose.mock.calls[0]![2](0);
  expect(action).not.toHaveBeenCalled();
});
