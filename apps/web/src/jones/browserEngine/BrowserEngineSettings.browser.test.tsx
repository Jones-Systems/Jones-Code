/* oxlint-disable t3code/no-mock-soup-in-tests -- same settings harness as the other Jones switches */
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ServerProfilesSettings } from "./ServerProfilesSettings";
import { previewEnvironment } from "~/state/preview";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { Menu, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { BrowserProfileMenuItems } from "../browserSession/BrowserProfileMenuItems";
import { useBrowserProfiles } from "./serverProfiles";
import { render } from "../../../test/render";
import "~/index.css";
import { BrowserEngineSettings } from "./BrowserEngineSettings";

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
      profiles: [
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
  await expect
    .element(screen.getByText("Managed Chrome on Mac mini", { exact: true }))
    .toBeVisible();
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
    input: { name: "Home" },
  });
  expect(server.refresh).toHaveBeenCalledTimes(4);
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
    expect(screen.getByRole("button", { name: "Create profile" }).element()).toHaveProperty(
      "disabled",
      !available,
    );
  },
);

vi.mock("~/state/server", async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original<typeof import("~/state/server")>()),
    environmentServerConfigsAtom: Atom.make(
      new Map([
        [
          EnvironmentId.make("mini"),
          {
            environment: { capabilities: { previewManagedProfiles: true } },
          },
        ],
      ]),
    ),
  };
});

it("disables only unavailable Managed Chrome in the new tab chooser and explains why", async () => {
  server.available = false;
  server.setupOpen = false;
  const open = vi.fn();
  function Chooser() {
    const { profiles } = useBrowserProfiles(EnvironmentId.make("mini"), [
      { id: "default", name: "Default", kind: "persistent" },
    ]);
    return (
      <Menu defaultOpen>
        <MenuTrigger>Open browser in a profile</MenuTrigger>
        <MenuPopup className="max-w-56">
          <BrowserProfileMenuItems host="Mac mini" profiles={profiles} onOpenProfile={open} />
        </MenuPopup>
      </Menu>
    );
  }
  await using _screen = await render(<Chooser />);
  const work = page.getByRole("menuitem", { name: /Work/ });
  await expect.element(work).toHaveAttribute("aria-disabled", "true");
  await expect
    .element(
      page.getByText(
        "Managed Chrome requires Google Chrome in Applications and an active Mac desktop session.",
      ),
    )
    .toBeVisible();
  await page.getByRole("menuitem", { name: "Default" }).click();
  expect(open).toHaveBeenCalledWith("default");
});
