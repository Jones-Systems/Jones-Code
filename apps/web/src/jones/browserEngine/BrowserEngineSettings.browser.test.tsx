/* oxlint-disable t3code/no-mock-soup-in-tests -- same settings harness as the other Jones switches */
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { profileLabels } from "./serverProfiles";
import { ServerProfilesSettings } from "./ServerProfilesSettings";
import { previewEnvironment } from "~/state/preview";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import "~/index.css";
import { BrowserEngineSettings } from "./BrowserEngineSettings";
import { browserIdentity } from "../browserSession/sessionState";

const state = vi.hoisted(() => ({ enabled: false, update: vi.fn() }));
vi.mock("~/components/settings/useScopedSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/components/settings/useScopedSettings")>()),
  useScopedSettings: (
    select: (settings: { serverBrowserUseInstalledChrome: boolean }) => unknown,
  ) => select({ serverBrowserUseInstalledChrome: state.enabled }),
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => state.update,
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

const name = "Use installed Google Chrome for browser tabs";

it("is off until someone turns it on", async () => {
  expect(DEFAULT_SERVER_SETTINGS.serverBrowserUseInstalledChrome).toBe(false);
  state.enabled = false;
  state.update.mockClear();
  await using screen = await render(<BrowserEngineSettings />);
  const toggle = screen.getByRole("switch", { name });
  await expect.element(toggle).not.toBeChecked();
  await toggle.click();
  expect(state.update).toHaveBeenCalledWith({ serverBrowserUseInstalledChrome: true });
});

it("goes back to the built-in browser", async () => {
  state.enabled = true;
  state.update.mockClear();
  await using screen = await render(<BrowserEngineSettings />);
  await expect.element(screen.getByRole("switch", { name })).toBeChecked();
  await screen.getByRole("button", { name: "Reset browser engine to default" }).click();
  expect(state.update).toHaveBeenCalledWith({ serverBrowserUseInstalledChrome: false });
});

const server = vi.hoisted(() => ({
  available: true,
  setupOpen: false,
  refresh: vi.fn(),
  command: vi.fn(async (_method: unknown, _args: unknown) => ({ _tag: "Success" })),
}));
vi.mock("~/state/query", async (original) => ({
  ...(await original<typeof import("~/state/query")>()),
  useEnvironmentQuery: () => ({
    data: {
      managedChromeAvailable: server.available,
      defaultProfileId: "default",
      profiles: [
        { id: "default", name: "Default", storeClass: "built-in" },
        {
          id: "managed-1",
          name: "Work",
          storeClass: "managed-chrome",
          provisioningState: server.setupOpen ? "setup-open" : "ready",
          detected1PasswordExtension: true,
        },
      ],
    },
    error: null,
    isPending: server.setupOpen,
    refresh: server.refresh,
  }),
}));
vi.mock("~/state/use-atom-command", async (original) => ({
  ...(await original<typeof import("~/state/use-atom-command")>()),
  useAtomCommand: (method: unknown) => (args: unknown) => server.command(method, args),
}));

it("distinguishes existing duplicates without colliding with numbered names", () => {
  const profiles = ["Work", "work", "Work (1)"].map((name, id) => ({ id, name }));
  expect(profileLabels(profiles).map((p) => p.name)).toEqual(["Work (2)", "work (3)", "Work (1)"]);
  expect(profiles[0]!.name).toBe("Work");
});

it("operates on the selected server and keeps managed profiles out of default and clear actions", async () => {
  const environmentId = EnvironmentId.make("mini");
  server.available = true;
  server.setupOpen = false;
  await using screen = await render(
    <div style={{ width: 360 }}>
      <ServerProfilesSettings environmentId={environmentId} host="Mac mini" />
    </div>,
  );
  await expect.element(screen.getByText("1Password detected")).toBeVisible();
  await expect.element(screen.getByText("Managed Chrome", { exact: true })).toBeVisible();
  await expect.element(screen.getByText(/Quit Chrome \(⌘Q\) on Mac mini/)).toBeVisible();
  await expect.element(screen.getByText(/never the agent default/)).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /Set default|Clear/ }))
    .not.toBeInTheDocument();
  const target = { environmentId, input: { profileId: "managed-1" } };
  const setup = screen.getByRole("button", { name: "Open setup window on Mac mini for Work" });
  const button = setup.element();
  expect(button.getBoundingClientRect().right).toBeLessThanOrEqual(
    button.parentElement!.getBoundingClientRect().right + 1,
  );
  await setup.click();
  expect(server.command).toHaveBeenCalledWith(previewEnvironment.openProfileSetupWindow, target);
  await screen.getByRole("button", { name: "Rename Work" }).click();
  const field = screen.getByRole("textbox", { name: "New profile name" });
  await expect.element(field).toHaveFocus();
  await field.fill("Office");
  await screen.getByRole("button", { name: "Save" }).click();
  expect(server.command).toHaveBeenCalledWith(previewEnvironment.renameProfile, {
    environmentId,
    input: { ...target.input, name: "Office" },
  });
  await screen.getByRole("button", { name: "Archive Work" }).click();
  await expect.element(screen.getByText(/Close all tabs using this profile first/)).toBeVisible();
  expect(server.command).not.toHaveBeenCalledWith(previewEnvironment.archiveProfile, target);
  await screen.getByRole("button", { name: "Cancel" }).click();
  await expect
    .element(screen.getByRole("button", { name: "Confirm archive of Work" }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Archive Work" }).click();
  await screen.getByRole("button", { name: "Confirm archive of Work" }).click();
  expect(server.command).toHaveBeenCalledWith(previewEnvironment.archiveProfile, target);
  await screen.getByRole("textbox", { name: "Profile name" }).fill("  Home  ");
  await screen.getByRole("button", { name: "Create profile" }).click();
  expect(server.command).toHaveBeenCalledWith(previewEnvironment.createProfile, {
    environmentId,
    input: { name: "Home", storeClass: "built-in" },
  });
  expect(server.refresh).toHaveBeenCalledTimes(4);
  await expect.element(screen.getByText(/Use the built-in browser/)).toBeVisible();
  await screen.getByRole("combobox", { name: "Profile storage" }).click();
  await screen.getByRole("option", { name: "Managed Chrome" }).click();
  await expect.element(screen.getByText(/Installing 1Password is optional/)).toBeVisible();
});

it.each([true, false])(
  "disables setup while unavailable or already open (available=%s)",
  async (available) => {
    server.available = available;
    server.setupOpen = available;
    await using screen = await render(
      <ServerProfilesSettings environmentId={EnvironmentId.make("remote")} host="Remote" />,
    );
    await expect
      .element(screen.getByRole("button", { name: "Open setup window on Remote for Work" }))
      .toBeDisabled();
    await expect
      .element(screen.getByText(available ? "Setup open" : /Managed Chrome requires/))
      .toBeVisible();
    await screen.getByRole("textbox", { name: "Profile name" }).fill("Still editable");
    await expect.element(screen.getByRole("button", { name: "Create profile" })).toBeEnabled();
  },
);

it("shows a live server rename in an open tab and hides the managed ID during loading", () => {
  const snapshot = {
    threadId: "thread",
    tabId: "tab",
    runtime: "server",
    navStatus: { _tag: "Idle" },
    canGoBack: false,
    canGoForward: false,
    profileId: "managed-1",
    updatedAt: "2026-12-12",
  } as const;
  const live = { id: snapshot.profileId, name: "Renamed", storeClass: "managed-chrome" };
  expect(browserIdentity(snapshot, []).profile).toBe("Managed Chrome");
  expect(
    browserIdentity({ ...snapshot, storeClass: "managed-chrome", profileName: "Newest" }, [live])
      .profile,
  ).toBe("Newest");
  expect(browserIdentity({ ...snapshot, profileName: "Old" }, [live]).profile).toBe("Renamed");
});

it("refuses to clear a managed profile before touching any desktop or server data", async () => {
  const { clearBrowserProfileData } = await import("~/components/settings/IntegrationsSettings");
  const ids = [EnvironmentId.make("mini")];
  const bridge = { clearCookies: vi.fn(), clearCache: vi.fn() };
  const clear = vi.fn();
  await expect(
    clearBrowserProfileData(bridge, ids, "managed-test", { environmentIds: ids, clear }),
  ).rejects.toThrow("cannot be cleared");
  expect(clear).not.toHaveBeenCalled();
  expect(bridge.clearCookies).not.toHaveBeenCalled();
  expect(bridge.clearCache).not.toHaveBeenCalled();
});
