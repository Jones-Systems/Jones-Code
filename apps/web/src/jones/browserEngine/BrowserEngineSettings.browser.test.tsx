/* oxlint-disable t3code/no-mock-soup-in-tests -- same settings harness as the other Jones switches */
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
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
