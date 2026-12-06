import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useLocation } from "@tanstack/react-router";
import { act, render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { SettingsBreadcrumb } from "./SettingsBreadcrumb";
import { SettingsSidebarNav } from "./SettingsSidebarNav";
import { settingsNavGroups, SETTINGS_NAV_LABELS, type SettingsSearchItem } from "./settingsSearch";
import { m } from "../../i18n/messages";

const THEME_ITEM: SettingsSearchItem = { id: "theme", title: "Theme", to: "/settings/appearance" };
const settingsSearch = vi.hoisted((): { items: ReadonlyArray<SettingsSearchItem> } => ({
  items: [],
}));

function setup(items: ReadonlyArray<SettingsSearchItem> = [THEME_ITEM]) {
  settingsSearch.items = items;
}

function renderNav() {
  return render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
}

vi.mock("./useAvailableSettingsSearchItems", () => ({
  useAvailableSettingsSearchItems: () => settingsSearch.items,
  useHasSecretProvidersEnvironment: () => false,
  useHasMcpToolsEnvironment: () => false,
}));
vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));

it("ignores composing keys in the search", async () => {
  setup();
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  const search = page.getByRole("combobox", { name: "Search settings" });
  await search.fill("theme");
  await expect.element(page.getByRole("option", { name: /Theme/ })).toBeVisible();

  for (const composition of [
    { key: "Enter", isComposing: true, keyCode: 13 },
    { key: "Enter", isComposing: false, keyCode: 229 },
    { key: "Escape", isComposing: true, keyCode: 27 },
    { key: "Escape", isComposing: false, keyCode: 229 },
    { key: "ArrowDown", isComposing: true, keyCode: 40 },
    { key: "ArrowUp", isComposing: true, keyCode: 38 },
  ]) {
    const event = new KeyboardEvent("keydown", { ...composition, bubbles: true, cancelable: true });
    await act(() => search.element().dispatchEvent(event));
    expect(event.defaultPrevented, JSON.stringify(composition)).toBe(false);
    expect(screen.router?.state.location.pathname).toBe("/settings/general");
    await expect.element(search).toHaveValue("theme");
  }

  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/settings/appearance"),
  );
});
it("moves Tab through every settings section", async () => {
  await page.viewport(1280, 800);
  await using _screen = await renderNav();
  await userEvent.click(page.getByRole("combobox", { name: "Search settings" }));

  const sections = settingsNavGroups(false, false)
    .flatMap((group) => group.paths)
    .map((to) => m(SETTINGS_NAV_LABELS[to]));
  const tabbed: string[] = [];
  for (let step = 0; step < sections.length; step += 1) {
    await userEvent.tab();
    const section = document.activeElement?.closest("[data-settings-section]");
    if (!section) break;
    tabbed.push(section.textContent ?? "");
  }
  expect(tabbed).toEqual(sections);
});

it("opens Jones Code Appearance and marks only that page as current", async () => {
  function SettingsNavigation() {
    const pathname = useLocation({ select: (location) => location.pathname });
    return (
      <SidebarProvider defaultOpen>
        <SettingsSidebarNav pathname={pathname} />
        <SettingsBreadcrumb pathname={pathname} />
      </SidebarProvider>
    );
  }
  await page.viewport(1280, 800);
  await using screen = await render(<SettingsNavigation />, { router: "/settings/jones-code" });
  const category = screen.getByRole("group", { name: "Jones Code" });
  const appearance = category.getByRole("button", { name: "Appearance", exact: true });
  const workflows = category.getByRole("button", { name: "Workflows", exact: true });
  await expect.element(workflows).toHaveAttribute("aria-current", "page");
  await appearance.click();
  await expect.element(appearance).toHaveAttribute("aria-current", "page");
  await expect.element(workflows).not.toHaveAttribute("aria-current");
  expect(screen.router?.state.location.pathname).toBe("/settings/jones-code/appearance");
  const breadcrumb = screen.getByRole("navigation", { name: "Settings breadcrumb" });
  expect(breadcrumb.element().textContent).toBe("Settings/Jones Code/Appearance");
});

it.each([1280, 390])("names each group by a heading outside it at %ipx wide", async (width) => {
  await page.viewport(width, 800);
  await using _screen = await renderNav();

  for (const name of ["Agents", "Code", "Connections", "Jones Code"]) {
    const heading = page.getByRole("heading", { name, level: 3 });
    await expect.element(heading).toBeInTheDocument();
    const group = page.getByRole("group", { name }).element();
    expect(group.getAttribute("aria-labelledby")).toBe(heading.element().id);
    expect(group.contains(heading.element()), `the ${name} heading is inside its group`).toBe(
      false,
    );
  }
  const nav = page.getByRole("navigation", { name: "Settings sections" }).element();
  const groups = new Set(
    [...nav.querySelectorAll("[data-settings-section]")].map((section) =>
      section.closest('[role="group"]'),
    ),
  );
  expect(groups.has(null)).toBe(false);
  expect(groups.size).toBe(settingsNavGroups(false, false).length);
  for (const group of groups) {
    const first = group?.querySelector("[data-settings-section]")?.textContent;
    const heading = document.getElementById(group?.getAttribute("aria-labelledby") ?? "");
    expect(heading?.tagName, `the group starting at ${first} has no heading`).toBe("H3");
  }
  expect(page.getByRole("tree").query()).toBeNull();
});
