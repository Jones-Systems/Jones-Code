import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DeviceHostUnavailableError,
  type DeviceDetail,
  type DeviceSummary,
} from "@t3tools/contracts/device";
import * as Effect from "effect/Effect";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { DeviceToolsPanel } from "~/components/device/DeviceToolsPanel";
import type { DeviceControls } from "~/components/device/useDeviceControls";
import { deviceEnvironment } from "~/state/device";
import { act, render } from "../../../test/render";
import { SimulatorAppPicker } from "./SimulatorAppPicker";
import "~/index.css";

const environmentId = EnvironmentId.make("remote");
const device: DeviceSummary = {
  hostId: "mini",
  id: "phone",
  name: "Phone",
  platform: "ios",
  version: "iOS",
  booted: true,
  physical: false,
};
const detail: DeviceDetail = {
  hostId: device.hostId,
  deviceId: device.id,
  foregroundApp: null,
  settings: {},
  readAt: "2026-12-01T00:00:00Z",
};
const apps = [
  { id: "com.example.two", name: "Sample 2" },
  { id: "com.example.ten", name: "Sample 10" },
];

function fixture() {
  const action = vi.fn<DeviceControls["act"]>().mockResolvedValue(true);
  const controls: DeviceControls = {
    detail,
    error: null,
    pending: false,
    disabled: false,
    foregroundApp: null,
    act: action,
  };
  const picker = (overrides: Partial<ComponentProps<typeof SimulatorAppPicker>> = {}) => (
    <SimulatorAppPicker
      environmentId={environmentId}
      device={device}
      controls={controls}
      {...overrides}
    />
  );
  return { action, controls, picker };
}

it("searches the current simulator by name or ID and launches once without predicting the foreground app", async () => {
  using read = vi
    .spyOn(deviceEnvironment.detail, "run")
    .mockReturnValue(Effect.succeed({ ...detail, installedApps: apps }));
  const { controls, action, picker } = fixture();
  const foreground = (id: string) => picker({ controls: { ...controls, foregroundApp: { id } } });
  await using screen = await render(foreground("com.example.two"));
  const trigger = screen.getByRole("combobox", { name: /Choose app/ });
  expect(read).not.toHaveBeenCalled();
  await trigger.click();
  await expect
    .element(page.getByRole("option").first())
    .toHaveAccessibleName("Sample 2 com.example.two");
  expect(read).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    environmentId,
    input: { hostId: "mini", deviceId: "phone", includeInstalledApps: true },
  });
  const selected = page.getByRole("option", { selected: true });
  await expect.element(selected).toHaveAccessibleName("Sample 2 com.example.two");
  const search = page.getByPlaceholder("Search by name or bundle ID");
  await search.fill("sample 2");
  await expect.element(page.getByRole("option")).toHaveLength(1);
  await search.fill("missing");
  await expect.element(page.getByText("No matching apps.")).toBeVisible();
  await search.fill("EXAMPLE.TEN");
  await page.getByRole("option", { name: /Sample 10/ }).click();
  await expect.element(search).not.toBeInTheDocument();
  await expect.element(trigger).toHaveTextContent("Sample 2");
  await screen.rerender(foreground("com.example.ten"));
  await expect.element(trigger).toHaveTextContent("Sample 10");
  await trigger.click();
  await expect.element(selected).toHaveAccessibleName("Sample 10 com.example.ten");
  expect(read).toHaveBeenCalledTimes(2);
  expect(action).toHaveBeenCalledExactlyOnceWith({ type: "launchApp", appId: "com.example.ten" });
});

it("retries failed or unavailable reads and distinguishes a confirmed empty list", async () => {
  const offline = new DeviceHostUnavailableError({ hostId: "mini", reason: "offline" });
  using read = vi
    .spyOn(deviceEnvironment.detail, "run")
    .mockReturnValueOnce(Effect.fail(offline))
    .mockReturnValueOnce(Effect.succeed({ ...detail, installedApps: null }))
    .mockReturnValueOnce(Effect.succeed({ ...detail, installedApps: [] }));
  const { picker, action } = fixture();
  await using screen = await render(picker());
  await screen.getByRole("combobox").click();
  await expect.element(page.getByText("Couldn’t load installed apps.")).toBeVisible();
  const retry = page.getByRole("button", { name: "Retry" });
  await retry.click();
  await expect.element(page.getByText("Installed apps are unavailable.")).toBeVisible();
  await retry.click();
  await expect.element(page.getByText("No user apps installed.")).toBeVisible();
  expect(read).toHaveBeenCalledTimes(3);
  expect(action).not.toHaveBeenCalled();
});

it("does not read apps on Android, physical devices or while controls are busy", async () => {
  using read = vi.spyOn(deviceEnvironment.detail, "run").mockReturnValue(Effect.succeed(detail));
  const { picker, controls, action } = fixture();
  await using screen = await render(picker({ device: { ...device, platform: "android" } }));
  await expect.element(screen.getByRole("combobox")).not.toBeInTheDocument();
  await screen.rerender(picker({ device: { ...device, physical: true } }));
  await expect.element(screen.getByRole("combobox")).not.toBeInTheDocument();
  await screen.rerender(picker({ controls: { ...controls, pending: true, disabled: true } }));
  const trigger = screen.getByRole("button", { name: "Choose app" });
  await expect.element(trigger).toHaveAttribute("aria-disabled", "true");
  await act(() => (trigger.element() as HTMLButtonElement).click());
  expect(read).not.toHaveBeenCalled();
  expect(action).not.toHaveBeenCalled();
});

it("keeps manual launch available when an older server omits the inventory", async () => {
  using _read = vi.spyOn(deviceEnvironment.detail, "run").mockReturnValue(Effect.succeed(detail));
  const { picker, controls, action } = fixture();
  await using screen = await render(
    <DeviceToolsPanel
      controls={controls}
      hostDiagnostics={undefined}
      device={device}
      access={null}
      axOverlay={false}
      onAxOverlayChange={() => {}}
      appPicker={picker()}
      videoSize={null}
      onClose={() => {}}
    />,
  );
  await screen.getByRole("combobox", { name: "Choose app" }).click();
  await expect.element(page.getByText(/Enter a bundle ID below/)).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await screen.getByPlaceholder("Bundle ID to launch").fill("com.example.manual");
  await screen.getByRole("button", { name: "Launch", exact: true }).click();
  expect(action).toHaveBeenCalledExactlyOnceWith({
    type: "launchApp",
    appId: "com.example.manual",
  });
});

it("discards an old environment's late inventory even when host and device IDs match", async () => {
  const late = Promise.withResolvers<DeviceDetail>();
  using read = vi
    .spyOn(deviceEnvironment.detail, "run")
    .mockReturnValueOnce(Effect.promise(() => late.promise))
    .mockReturnValueOnce(Effect.succeed({ ...detail, installedApps: [] }));
  const { picker, action } = fixture();
  await using screen = await render(picker());
  await screen.getByRole("combobox").click();
  await expect.element(page.getByText("Loading apps…")).toBeVisible();
  const other = EnvironmentId.make("other");
  await screen.rerender(picker({ environmentId: other }));
  await screen.getByRole("combobox").click();
  await expect.element(page.getByText("No user apps installed.")).toBeVisible();
  await act(() => late.resolve({ ...detail, installedApps: apps }));
  expect(read.mock.calls[1]?.[1].environmentId).toBe(other);
  await expect.element(page.getByRole("option")).not.toBeInTheDocument();
  expect(action).not.toHaveBeenCalled();
});
