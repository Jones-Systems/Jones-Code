import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { render } from "../../../test/render";
import {
  readBrowserClientSettings,
  writeBrowserClientSettings,
} from "../../clientPersistenceStorage";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import { searchSettings } from "../../components/settings/settingsSearch";
import {
  SidebarBrandWidthProbe,
  SidebarChromeHeader,
} from "../../components/sidebar/SidebarChrome";
import { SidebarProvider } from "../../components/ui/sidebar";
import { HistoryNavigationButtonsSettingRow } from "./HistoryNavigationButtonsSettings";
import "~/index.css";

it("finds the appearance control, persists hiding, restores visibility, and updates the sidebar header", async () => {
  const stored = localStorage.getItem("t3code:client-settings:v1");
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  try {
    await page.viewport(1280, 800);
    expect(searchSettings("Show back and forward buttons")[0]).toMatchObject({
      id: "show-history-navigation-buttons",
      to: "/settings/jones-code/appearance",
    });

    writeBrowserClientSettings(DEFAULT_CLIENT_SETTINGS);
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);

    await using first = await render(
      <SidebarProvider>
        <SidebarBrandWidthProbe isElectron onWidthChange={() => {}} />
        <SidebarChromeHeader isElectron />
        <HistoryNavigationButtonsSettingRow />
      </SidebarProvider>,
    );

    const toggle = first.getByRole("switch", { name: "Show back and forward buttons" });
    await expect.element(toggle).toBeChecked();
    await expect.element(first.getByRole("button", { name: "Go back" })).toBeInTheDocument();
    await expect.element(first.getByRole("button", { name: "Go forward" })).toBeInTheDocument();
    expect(
      first.container.querySelector(
        '[aria-hidden="true"] .w-\\[calc\\(2\\*var\\(--workspace-titlebar-control-size\\)\\)\\]',
      ),
    ).not.toBeNull();

    await toggle.click();
    await expect.poll(() => readBrowserClientSettings()?.showHistoryNavigationButtons).toBe(false);
    await expect.element(toggle).not.toBeChecked();
    expect(first.container.querySelector('button[aria-label="Go back"]')).toBeNull();
    expect(first.container.querySelector('button[aria-label="Go forward"]')).toBeNull();
    expect(
      first.container.querySelector(
        '[aria-hidden="true"] .w-\\[calc\\(2\\*var\\(--workspace-titlebar-control-size\\)\\)\\]',
      ),
    ).toBeNull();

    await first.unmount();
    __resetClientSettingsPersistenceForTests();

    await using second = await render(
      <SidebarProvider>
        <SidebarChromeHeader isElectron />
        <HistoryNavigationButtonsSettingRow />
      </SidebarProvider>,
    );
    const restored = second.getByRole("switch", { name: "Show back and forward buttons" });
    await expect.element(restored).not.toBeChecked();
    expect(second.container.querySelector('button[aria-label="Go back"]')).toBeNull();
    expect(second.container.querySelector('button[aria-label="Go forward"]')).toBeNull();

    await restored.click();
    await expect.element(restored).toBeChecked();
    await expect.poll(() => readBrowserClientSettings()?.showHistoryNavigationButtons).toBe(true);
    await expect.element(second.getByRole("button", { name: "Go back" })).toBeInTheDocument();
    await expect.element(second.getByRole("button", { name: "Go forward" })).toBeInTheDocument();
  } finally {
    await page.viewport(previousViewport.width, previousViewport.height);
    __resetClientSettingsPersistenceForTests();
    if (stored === null) localStorage.removeItem("t3code:client-settings:v1");
    else localStorage.setItem("t3code:client-settings:v1", stored);
  }
});
