import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type DeviceServiceState, WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// Loaded here so the lazy route's first transform stays out of the test's timeout.
import "~/components/ChatView";
import {
  applyDeviceSnapshot,
  resetDeviceSessionBaselinesForTests,
} from "~/components/preview/agentOpenedPreviews";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
  answerRpc,
  ENVIRONMENT_ID,
  type FakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import "~/index.css";

// The app runs its normal client runtime against the shared fake environment.
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the fake environment has no other way in
vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (original) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    original<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const phone = {
  hostId: "local",
  id: "phone",
  platform: "ios",
  name: "Test iPhone",
  version: "iOS 19",
  booted: true,
  physical: false,
} as const;

const deviceState = (threadId: DeviceServiceState["sessions"][number]["threadId"] | null) =>
  ({
    hosts: [
      {
        id: "local",
        kind: "local",
        label: "This Mac",
        platforms: [{ platform: "ios", available: true }],
        hubInstalled: true,
        agentDeviceInstalled: true,
      },
    ],
    hostStatus: "ready",
    hostStatuses: { local: { status: "ready" } },
    devices: [phone],
    sessions: threadId
      ? [
          {
            threadId,
            hostId: "local",
            deviceId: "phone",
            platform: "ios",
            openedAt: "2026-01-01T00:00:00.000Z",
          },
        ]
      : [],
    onboardingCompleted: true,
    agentAccessEnabled: true,
    hubBasePath: "/api/device-hub",
    revision: 1,
  }) satisfies DeviceServiceState;

/** The app on one thread, whose agent can open and close the simulator. */
async function openThread(name: string) {
  const stack = new AsyncDisposableStack();
  const reset = () => {
    resetDeviceSessionBaselinesForTests();
    usePreviewMiniPlayerStore.setState({ byThreadKey: {} });
    useRightPanelStore.setState({ byThreadKey: {} });
  };
  reset();
  stack.defer(reset);
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1400, 900);
  stack.defer(() => page.viewport(previous.width, previous.height));
  const thread = threadWithHistory(name, 1);
  stack.use(installFakeEnvironment([thread]));
  let served: DeviceServiceState = deviceState(null);
  stack.use(
    answerRpc(WS_METHODS.subscribeDeviceState, () =>
      Stream.suspend(() => Stream.concat(Stream.make(served), Stream.never)),
    ),
  );
  stack.use(answerRpc(WS_METHODS.deviceList, () => Effect.succeed({ devices: [phone] })));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  const serve = (state: DeviceServiceState) =>
    act(() => {
      served = state;
      applyDeviceSnapshot(ENVIRONMENT_ID, state, {
        sheetLayout: false,
        autoShowFloatingPreview: true,
      });
    });
  await serve(deviceState(null));
  return {
    threadKey: scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id)),
    startDevice: () => serve(deviceState(thread.id)),
    endDevice: () => serve(deviceState(null)),
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

const float = page.getByLabelText("Floating device preview", { exact: true });
const launcher = page.getByText("Open a surface", { exact: true });
const toggle = page.getByRole("button", { name: "Toggle right panel", exact: true });
const deviceTab = page.getByRole("button", { name: "Test iPhone", exact: true });
const filesTab = page.getByRole("button", { name: "Files", exact: true });

it("opening the panel shows the floating device, and closes again when the device ends", async () => {
  await using app = await openThread("device-float-open");
  await app.startDevice();
  await expect.element(float).toBeVisible();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");

  await toggle.click();
  await expect.element(deviceTab).toHaveAttribute("aria-pressed", "true");
  await expect.element(float).not.toBeInTheDocument();
  await expect.element(launcher).not.toBeInTheDocument();

  await app.endDevice();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  await expect.element(deviceTab).not.toBeInTheDocument();
});

it("a device that starts beside an open tab waits in its own tab until selected", async () => {
  await using app = await openThread("device-float-tab");
  await toggle.click();
  await page.getByRole("button", { name: /^Files/ }).click();
  await app.startDevice();
  await expect.element(float).toBeVisible();
  await expect.element(filesTab).toHaveAttribute("aria-pressed", "true");

  await deviceTab.click();
  await expect.element(deviceTab).toHaveAttribute("aria-pressed", "true");
  await expect.element(float).not.toBeInTheDocument();
});

it("a device that starts while the launcher is open replaces the launcher", async () => {
  await using app = await openThread("device-float-launcher");
  await toggle.click();
  await expect.element(launcher).toBeVisible();
  await app.startDevice();
  await expect.element(deviceTab).toHaveAttribute("aria-pressed", "true");
  await expect.element(float).not.toBeInTheDocument();
});

it("the Device action docks the floating device, then opens the picker", async () => {
  await using app = await openThread("device-float-action");
  await toggle.click();
  await page.getByRole("button", { name: /^Files/ }).click();
  await app.startDevice();
  await expect.element(float).toBeVisible();
  const chooseDevice = async () => {
    await page.getByRole("button", { name: "Add panel surface" }).click();
    await page.getByRole("menuitem", { name: /^Device/ }).click();
  };
  await chooseDevice();
  await expect.element(deviceTab).toHaveAttribute("aria-pressed", "true");
  await expect.element(float).not.toBeInTheDocument();

  await chooseDevice();
  await expect
    .poll(() => useRightPanelStore.getState().byThreadKey[app.threadKey]?.activeSurfaceId)
    .toBe("device");
  await expect.element(deviceTab).toBeInTheDocument();
});
