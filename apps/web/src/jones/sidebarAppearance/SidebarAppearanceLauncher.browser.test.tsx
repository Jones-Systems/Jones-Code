import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { createSearchHighlight } from "../../components/sidebar/SidebarSearchResults";
import { SidebarThreadHeader } from "../../components/sidebar/SidebarThreadHeader";
import { SidebarContent, SidebarGroup, SidebarProvider } from "../../components/ui/sidebar";
import { SidebarAppearanceLauncher } from "./SidebarAppearanceLauncher";
import { SidebarAppearanceProvider, useSidebarAppearanceHost } from "./useSidebarAppearanceHost";
import { SIDEBAR_APPEARANCE_STORAGE_KEY } from "./model";
import { THREAD_BOARD_APPEARANCE_KEY } from "./threadBoardAppearance";
import "~/index.css";

const searchHighlight = createSearchHighlight();

function renderWithSidebar(ui: ReactNode) {
  return render(<SidebarProvider>{ui}</SidebarProvider>);
}

function Fixture({ narrow = false }: { narrow?: boolean }) {
  const host = useSidebarAppearanceHost();
  return (
    <SidebarAppearanceProvider host={host}>
      <aside
        data-slot="sidebar"
        style={narrow ? { width: 240, position: "fixed", right: 0, top: 0 } : { width: 280 }}
      >
        <SidebarAppearanceLauncher />
        <input aria-label="Rename thread" />
        <button type="button" onClick={() => host.update({ cardScale: 0.87 })}>
          Sidebar action
        </button>
        <output data-testid="presentation">{JSON.stringify(host.presented)}</output>
      </aside>
    </SidebarAppearanceProvider>
  );
}
function appearanceStorage(): Disposable {
  const previous = localStorage.getItem(SIDEBAR_APPEARANCE_STORAGE_KEY);
  localStorage.removeItem(SIDEBAR_APPEARANCE_STORAGE_KEY);
  return {
    [Symbol.dispose]() {
      vi.restoreAllMocks();
      if (previous === null) localStorage.removeItem(SIDEBAR_APPEARANCE_STORAGE_KEY);
      else localStorage.setItem(SIDEBAR_APPEARANCE_STORAGE_KEY, previous);
    },
  };
}

it("keeps the sidebar usable, compares without saving, and restores focus on Escape", async () => {
  using _storage = appearanceStorage();
  await using screen = await renderWithSidebar(<Fixture />);
  await screen.getByRole("button", { name: "Sidebar appearance", exact: true }).click();
  await expect.element(page.getByRole("dialog", { name: "Sidebar appearance" })).toBeVisible();
  const panel = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(panel.getAttribute("aria-modal")).toBe("false");
  await page.getByRole("button", { name: "Compare with Original" }).click();
  expect(localStorage.getItem(SIDEBAR_APPEARANCE_STORAGE_KEY)).toBeNull();
  expect(screen.container.querySelector('[data-testid="presentation"]')!.textContent).toContain(
    '"cardScale":1',
  );
  await screen.getByRole("textbox", { name: "Rename thread" }).fill("Still editable");
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await screen.getByRole("button", { name: "Sidebar action" }).click();
  expect(screen.container.querySelector('[data-testid="presentation"]')!.textContent).toContain(
    '"cardScale":0.87',
  );
  await expect.element(page.getByRole("button", { name: "Compare with Original" })).toBeVisible();
  await page.getByRole("button", { name: "Compare with Original" }).click();
  await act(() => panel.focus());
  await userEvent.keyboard("{Escape}");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Sidebar appearance");
  expect(screen.container.querySelector('[data-testid="presentation"]')!.textContent).toContain(
    '"cardScale":0.87',
  );
});

it("applies Workstream choices, preserves boost in presets, and exposes denied writes", async () => {
  using _storage = appearanceStorage();
  localStorage.setItem(
    SIDEBAR_APPEARANCE_STORAGE_KEY,
    JSON.stringify({ threadTitleBrightnessBoost: 65 }),
  );
  await using screen = await renderWithSidebar(<Fixture />);
  await screen.getByRole("button", { name: "Sidebar appearance", exact: true }).click();
  const filters = page.getByRole("group", { name: "Header filter buttons", exact: true });
  const accent = page.getByRole("group", { name: "Left accent line", exact: true });
  await expect.element(filters.getByRole("radio", { name: /^Hidden/ })).toBeChecked();
  await expect.element(accent.getByRole("radio", { name: /^Visible/ })).toBeChecked();
  await page.getByRole("radio", { name: "Original ○", exact: true }).click();
  await expect.element(filters.getByRole("radio", { name: /^Visible/ })).toBeChecked();
  await accent.getByRole("radio", { name: "Hidden", exact: true }).click();
  expect(JSON.parse(localStorage.getItem(SIDEBAR_APPEARANCE_STORAGE_KEY)!)).toMatchObject({
    threadTitleBrightnessBoost: 65,
    workstreamFilterButtons: "visible",
    workstreamAccentLine: "hidden",
  });
  await page.getByRole("button", { name: "Reset all" }).click();
  expect(localStorage.getItem(SIDEBAR_APPEARANCE_STORAGE_KEY)).toBeNull();
  expect(screen.container.querySelector('[data-testid="presentation"]')!.textContent).toContain(
    '"threadTitleBrightnessBoost":50',
  );
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("denied", "SecurityError");
  });
  await page.getByRole("radio", { name: "Original ○", exact: true }).click();
  await expect
    .element(page.getByText("Couldn't save; showing the saved appearance.", { exact: true }))
    .toHaveTextContent("Couldn't save; showing the saved appearance.");
  expect(screen.container.querySelector('[data-testid="presentation"]')!.textContent).toContain(
    '"cardScale":0.93',
  );
});

it("shows the selected VPS symbol at the same size as a thread card", async () => {
  using _storage = appearanceStorage();
  await using screen = await renderWithSidebar(<Fixture />);
  await screen.getByRole("button", { name: "Sidebar appearance", exact: true }).click();
  const sample = document.querySelector('[aria-label="Example VPS thread card"]')!;
  const icon = () => sample.querySelector("svg")!;
  const filledHalves = () => icon().querySelectorAll('path[fill="currentColor"][mask]').length;
  expect(icon().getBoundingClientRect().width).toBeCloseTo(12 * 0.93, 1);
  expect(icon().classList.contains("lucide-brain")).toBe(true);
  await page.getByRole("radio", { name: "Filled", exact: true }).click();
  expect(filledHalves()).toBe(2);
  await page.getByRole("radio", { name: "Left", exact: true }).click();
  expect(filledHalves()).toBe(1);
  await page
    .getByRole("group", { name: "VPS symbol", exact: true })
    .getByRole("radio", { name: /Outline .*selected default/ })
    .click();
  expect(icon().classList.contains("lucide-brain")).toBe(true);
});

it("falls back in flow when there is no room for a 280px panel", async () => {
  using _storage = appearanceStorage();
  await using screen = await renderWithSidebar(<Fixture narrow />);
  await screen.getByRole("button", { name: "Sidebar appearance", exact: true }).click();
  const panel = screen.container.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(panel).not.toBeNull();
  expect(getComputedStyle(panel).position).toBe("relative");
  expect(panel.getBoundingClientRect().width).toBeLessThanOrEqual(240);
});

it("reserves the real SidebarContent thread viewport in a short narrow window", async () => {
  using _storage = appearanceStorage();
  function SidebarFixture() {
    const host = useSidebarAppearanceHost();
    return (
      <SidebarAppearanceProvider host={host}>
        <aside
          data-slot="sidebar"
          data-sidebar="sidebar"
          style={{
            position: "fixed",
            right: 0,
            top: 0,
            width: 240,
            height: 400,
            display: "flex",
            flexDirection: "column",
          }}
        >
          <div style={{ height: 52, flexShrink: 0 }}>Chrome</div>
          <SidebarContent
            fixedHeader={
              <SidebarGroup>
                <SidebarThreadHeader
                  hasProjects={false}
                  projectScope={null}
                  onNewProject={() => {}}
                  onNewWorkstream={() => {}}
                  sidebarAppearanceLauncher={<SidebarAppearanceLauncher />}
                  onNewThread={() => {}}
                  newThreadDisabled={false}
                  newThreadShortcutLabel={null}
                  newThreadInProjectShortcutLabel={null}
                  showNewThreadInProjectHint={false}
                  searchInputRef={{ current: null }}
                  searchQuery=""
                  onSearchQueryChange={() => {}}
                  onSearchFocus={() => {}}
                  onSearchKeyDown={() => {}}
                  isSearching={false}
                  searchResultKeys={[]}
                  searchHighlight={searchHighlight}
                  onClearSearch={() => {}}
                />
              </SidebarGroup>
            }
          >
            <button type="button">Thread remains clickable</button>
            <div style={{ height: 900 }}>More thread cards</div>
          </SidebarContent>
          <div style={{ height: 84, flexShrink: 0 }}>Footer</div>
        </aside>
      </SidebarAppearanceProvider>
    );
  }
  await using screen = await renderWithSidebar(<SidebarFixture />);
  const trigger = screen.getByRole("button", { name: "Sidebar appearance", exact: true });
  const button = trigger.element();
  const newWorkstream = screen
    .getByRole("button", { name: "New Workstream", exact: true })
    .element();
  const newThread = screen.getByRole("button", { name: "New thread", exact: true }).element();
  expect(button.previousElementSibling).toBe(newWorkstream);
  expect(button.nextElementSibling).toBe(newThread);
  expect(button.getBoundingClientRect().top).toBe(newThread.getBoundingClientRect().top);
  const viewport = screen.container.querySelector<HTMLElement>(
    '[data-slot="scroll-area-viewport"]',
  )!;
  const before = viewport.getBoundingClientRect().height;
  await trigger.click();
  const panel = screen.container.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(getComputedStyle(panel).position).toBe("relative");
  expect(panel.getBoundingClientRect().top).toBeGreaterThan(button.getBoundingClientRect().bottom);
  expect(panel.getBoundingClientRect().width).toBeGreaterThan(200);
  expect(panel.getBoundingClientRect().height).toBeLessThanOrEqual(before * 0.4 + 1);
  expect(viewport.getBoundingClientRect().height).toBeGreaterThanOrEqual(before * 0.6 - 1);
  expect(viewport.getBoundingClientRect().height).toBeGreaterThan(100);
  await screen.getByRole("button", { name: "Thread remains clickable" }).click();
  await expect.element(page.getByRole("dialog", { name: "Sidebar appearance" })).toBeVisible();
});

it("invalidates Compare on cross-tab changes without reviving an earlier comparison", async () => {
  using _storage = appearanceStorage();
  await using screen = await renderWithSidebar(<Fixture />);
  await screen.getByRole("button", { name: "Sidebar appearance", exact: true }).click();
  await page.getByRole("button", { name: "Compare with Original" }).click();
  await expect
    .poll(
      () =>
        JSON.parse(screen.container.querySelector('[data-testid="presentation"]')!.textContent!)
          .cardScale,
    )
    .toBe(1);
  await act(() => {
    localStorage.setItem(SIDEBAR_APPEARANCE_STORAGE_KEY, JSON.stringify({ cardScale: 0.87 }));
    window.dispatchEvent(new StorageEvent("storage", { key: SIDEBAR_APPEARANCE_STORAGE_KEY }));
  });
  await expect
    .poll(
      () =>
        JSON.parse(screen.container.querySelector('[data-testid="presentation"]')!.textContent!)
          .cardScale,
    )
    .toBe(0.87);
  await expect.element(page.getByRole("button", { name: "Compare with Original" })).toBeVisible();
  await act(() => {
    localStorage.removeItem(SIDEBAR_APPEARANCE_STORAGE_KEY);
    window.dispatchEvent(new StorageEvent("storage", { key: SIDEBAR_APPEARANCE_STORAGE_KEY }));
  });
  await expect
    .poll(
      () =>
        JSON.parse(screen.container.querySelector('[data-testid="presentation"]')!.textContent!)
          .cardScale,
    )
    .toBe(0.93);
  await expect.element(page.getByRole("button", { name: "Compare with Original" })).toBeVisible();
  expect(localStorage.getItem(SIDEBAR_APPEARANCE_STORAGE_KEY)).toBeNull();
});

it("exposes live status filter pill controls inside the floating sidebar appearance popover", async () => {
  using _storage = appearanceStorage();
  const previousBoard = localStorage.getItem(THREAD_BOARD_APPEARANCE_KEY);
  localStorage.removeItem(THREAD_BOARD_APPEARANCE_KEY);
  try {
    await using screen = await renderWithSidebar(<Fixture />);
    await screen.getByRole("button", { name: "Sidebar appearance", exact: true }).click();
    await expect.element(page.getByRole("slider", { name: "Pill height" })).toBeVisible();
    await page
      .getByRole("group", { name: "Pinned filter style" })
      .getByRole("button", { name: "Pin + live counts (P2)" })
      .click();
    expect(JSON.parse(localStorage.getItem(THREAD_BOARD_APPEARANCE_KEY)!)).toMatchObject({
      statusPillPinnedStyle: "counts",
    });
    await page.getByRole("button", { name: "Reset status filter pills" }).click();
    expect(localStorage.getItem(THREAD_BOARD_APPEARANCE_KEY)).toBeNull();
  } finally {
    if (previousBoard === null) localStorage.removeItem(THREAD_BOARD_APPEARANCE_KEY);
    else localStorage.setItem(THREAD_BOARD_APPEARANCE_KEY, previousBoard);
  }
});
