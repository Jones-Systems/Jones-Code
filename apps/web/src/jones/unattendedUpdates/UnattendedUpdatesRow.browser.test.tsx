/* oxlint-disable t3code/no-mock-soup-in-tests -- the row reads live settings and environment atoms that have no fixture layer */
import type { UnattendedUpdatesSettings } from "@t3tools/contracts/jones/unattendedUpdates";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import "~/index.css";
import { UnattendedUpdatesRow } from "./UnattendedUpdatesRow";

const host = vi.hoisted(() => ({
  saved: {} as unknown,
  supported: true,
  update: vi.fn(),
}));
vi.mock("~/components/settings/useScopedSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/components/settings/useScopedSettings")>()),
  useScopedSettings: (select: (settings: unknown) => unknown) =>
    select({ unattendedUpdates: host.saved }),
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => host.update,
}));
vi.mock("~/components/settings/SettingsScopeContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/components/settings/SettingsScopeContext")>()),
  useSettingsScope: () => ({
    connectedEnvironments: [
      {
        environmentId: "environment-1",
        label: "Laptop",
        serverConfig: { environment: { capabilities: { unattendedUpdates: host.supported } } },
      },
    ],
  }),
}));
// A writable primary environment, so the server-scoped row is interactive.
vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("~/hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/hooks/useSettings")>()),
  usePrimarySettingsAvailable: () => true,
}));

const name = "Install updates overnight";
const reset = "Reset overnight installs to default";
const off: UnattendedUpdatesSettings = DEFAULT_SERVER_SETTINGS.unattendedUpdates;
const on: UnattendedUpdatesSettings = {
  enabled: true,
  windowStart: "01:00",
  windowEnd: "05:00",
  timeZone: "America/Detroit",
};

const setHost = (saved: UnattendedUpdatesSettings, supported = true) => {
  host.saved = saved;
  host.supported = supported;
  host.update.mockClear();
};

it("starts off with no window to fill in, and turns on with this browser's time zone", async () => {
  setHost(off);
  await using screen = await render(<UnattendedUpdatesRow />);
  const toggle = screen.getByRole("switch", { name });
  await expect.element(toggle).not.toBeChecked();
  await expect.element(screen.getByLabelText("Time zone")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: reset })).not.toBeInTheDocument();
  await toggle.click();
  expect(host.update).toHaveBeenCalledWith({
    unattendedUpdates: {
      enabled: true,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
  });
});

it("keeps a chosen time zone when it is turned off, and resets everything together", async () => {
  setHost(on);
  await using screen = await render(<UnattendedUpdatesRow />);
  await screen.getByRole("switch", { name }).click();
  expect(host.update).toHaveBeenLastCalledWith({ unattendedUpdates: { enabled: false } });
  await screen.getByRole("button", { name: reset }).click();
  expect(host.update).toHaveBeenLastCalledWith({
    unattendedUpdates: off,
  });
});

it("saves one changed field and refuses an unknown time zone", async () => {
  setHost(on);
  await using screen = await render(<UnattendedUpdatesRow />);
  await screen.getByLabelText("Until").fill("04:30");
  const zone = screen.getByLabelText("Time zone");
  await zone.fill("Mars/Olympus");
  expect(host.update).toHaveBeenCalledWith({ unattendedUpdates: { windowEnd: "04:30" } });
  await screen.getByLabelText("From").click();
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(host.update).toHaveBeenCalledOnce();
  await zone.fill("Europe/Berlin");
  await screen.getByLabelText("From").click();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  expect(host.update).toHaveBeenLastCalledWith({
    unattendedUpdates: { timeZone: "Europe/Berlin" },
  });
});

it("cannot be turned on for a server that does not support it", async () => {
  setHost(off, false);
  await using screen = await render(<UnattendedUpdatesRow />);
  await expect.element(screen.getByRole("switch", { name })).toBeDisabled();
});
