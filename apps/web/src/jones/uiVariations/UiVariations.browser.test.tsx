import { describe, expect, it, vi } from "vite-plus/test";
import type { DesktopBridge } from "@t3tools/contracts/ipc";
import type { UiVariationEntry, UiVariationsSnapshot } from "@t3tools/contracts/jones/uiVariations";
import { render } from "../../../test/render";
import { searchSettings } from "../../components/settings/settingsSearch";
import { computeUiVariationsPopoverContentWidth } from "./SidebarUiVariationsButton";
import { UiVariationsSettingsSection } from "./UiVariationsSettingsSection";
import "~/index.css";

function installDesktopBridge(bridge: DesktopBridge): Disposable {
  const original = window.desktopBridge;
  window.desktopBridge = bridge;
  return {
    [Symbol.dispose]() {
      if (original === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = original;
      }
      window.localStorage.removeItem("jones:ui-variations:seen-v1");
    },
  };
}

describe("UiVariationsSettingsSection", () => {
  it("is discoverable by searching 'custom' or 'variation' in Settings", () => {
    expect(searchSettings("custom").some((item) => item.id === "ui-variations")).toBe(true);
    expect(searchSettings("variation")[0]).toMatchObject({
      id: "ui-variations",
      to: "/settings/jones-code/appearance",
    });
  });

  it("sizes the sidebar popover symmetrically to stop at the composer edge without touching the left border", () => {
    // Icon center at 240px, composer border at 420px -> 176px each side (352px total - 26px chrome = 326px).
    expect(
      computeUiVariationsPopoverContentWidth({
        triggerLeft: 226,
        triggerWidth: 28,
        composerLeft: 420,
      }),
    ).toBe(326);

    // Near the left edge (icon center at 180px) -> capped to 164px each side (328px total - 26px = 302px).
    expect(
      computeUiVariationsPopoverContentWidth({
        triggerLeft: 166,
        triggerWidth: 28,
        composerLeft: 420,
      }),
    ).toBe(302);

    // Without a composer on screen, falls back to 384px total (358px content).
    expect(
      computeUiVariationsPopoverContentWidth({
        triggerLeft: 226,
        triggerWidth: 28,
        composerLeft: null,
      }),
    ).toBe(358);
  });

  it("lists named variations, marks unseen updates, swaps, removes, restores default, and opens the folder", async () => {
    window.localStorage.removeItem("jones:ui-variations:seen-v1");
    let activeVariationId: string | null = null;
    let variations: UiVariationEntry[] = [
      {
        id: "ui-variations-switcher",
        name: "UI Variations Switcher",
        description: "One-click switching between folder-backed UI variations.",
        directory: "/Users/example/.t3/ui-variations/ui-variations-switcher",
        createdAt: "2026-12-14T01:00:00.000Z",
        updatedAt: "2026-12-14T01:00:00.000Z",
        branch: "t3/ui-variations-switcher",
        commit: "abcdef1234",
        source: "Local",
      },
      {
        id: "composer-model-picker",
        name: "Compact Model Picker & Separate Mic/Send",
        description: "Fits High effort width and puts mic left of Superwhisper.",
        directory: "/Users/example/.t3/ui-variations/composer-model-picker",
        createdAt: "2026-12-14T00:00:00.000Z",
        updatedAt: "2026-12-14T02:00:00.000Z",
        branch: "t3/fix-model-spacing-and-composer-controls",
        commit: "48feb77170",
        source: "Local preview",
      },
    ];
    const listeners = new Set<() => void>();
    const openFolder = vi.fn(async () => {});
    const select = vi.fn(async (nextId: string | null) => {
      activeVariationId = nextId;
      for (const listener of listeners) listener();
    });
    const remove = vi.fn(async (targetId: string) => {
      variations = variations.filter((entry) => entry.id !== targetId);
      if (activeVariationId === targetId) activeVariationId = null;
      for (const listener of listeners) listener();
    });

    const list = vi.fn(async (): Promise<UiVariationsSnapshot> => ({
      variationsDir: "/Users/example/.t3/ui-variations",
      activeVariationId,
      activeCustomFrontend:
        activeVariationId === null ? null : `/Users/example/.t3/ui-variations/${activeVariationId}`,
      variations,
    }));

    using _bridge = installDesktopBridge({
      uiVariations: {
        list,
        select,
        remove,
        openFolder,
        onChange: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    } as unknown as DesktopBridge);

    await using screen = await render(<UiVariationsSettingsSection />);

    await expect.element(screen.getByText("/Users/example/.t3/ui-variations")).toBeVisible();
    await expect
      .element(screen.getByText("Compact Model Picker & Separate Mic/Send"))
      .toBeVisible();
    await expect.element(screen.getByText("UI Variations Switcher")).toBeVisible();

    // Unseen update dot shows for composer-model-picker (updatedAt > createdAt).
    const unseenDot = screen.getByRole("status", { name: "Updated since last viewed" });
    await expect.element(unseenDot).toBeVisible();

    const composerButton = screen.getByRole("button", {
      name: /^Compact Model Picker & Separate Mic\/Send/,
    });
    await composerButton.click();
    expect(select).toHaveBeenCalledWith("composer-model-picker");
    await expect.element(unseenDot).not.toBeInTheDocument();

    const defaultButton = screen.getByRole("button", { name: /Default \(Bundled\)/ });
    await expect.element(defaultButton).toBeEnabled();
    await defaultButton.click();
    expect(select).toHaveBeenCalledWith(null);

    await screen.getByRole("button", { name: "Remove UI Variations Switcher" }).click();
    expect(remove).toHaveBeenCalledWith("ui-variations-switcher");
    await expect.element(screen.getByText("UI Variations Switcher")).not.toBeInTheDocument();

    await screen.getByRole("button", { name: "Open folder" }).click();
    expect(openFolder).toHaveBeenCalledTimes(1);
  });

  it("offers the newer disk build even when Settings opens after a background publish", async () => {
    const entry = {
      id: "compact",
      name: "Compact Composer",
      description: "Tighter spacing in the composer.",
      directory: "/example/ui-variations/compact",
      createdAt: "2026-12-14T01:00:00.000Z",
      updatedAt: "2026-12-14T02:00:00.000Z",
      branch: null,
      commit: null,
      source: null,
    };
    let loaded = entry.createdAt;
    const select = vi.fn(async () => {
      loaded = entry.updatedAt;
    });
    using _bridge = installDesktopBridge({
      uiVariations: {
        list: async () => ({
          variationsDir: "/example/ui-variations",
          activeCustomFrontend: entry.directory,
          activeVariationId: entry.id,
          activeVariationUpdatedAt: loaded,
          variations: [entry],
        }),
        select,
        onChange: () => () => {},
      },
    } as unknown as DesktopBridge);
    await using screen = await render(<UiVariationsSettingsSection />);
    const row = screen.getByRole("button", { name: /^Compact Composer/ });
    const dot = screen.getByRole("status", { name: "Updated since last viewed" });
    await expect.element(dot).toBeVisible();
    await expect.element(row).toBeEnabled();
    await row.click();
    expect(select).toHaveBeenCalledWith(entry.id);
    await expect.element(dot).not.toBeInTheDocument();
    await expect.element(row).toBeDisabled();
  });

  it("shows a helpful fallback and custom frontend picker on older desktop hosts", async () => {
    const chooseCustomFrontend = vi.fn(async () => {});
    using _bridge = installDesktopBridge({
      uiVariations: undefined,
      isCustomFrontend: () => false,
      chooseCustomFrontend,
    } as unknown as DesktopBridge);

    await using screen = await render(<UiVariationsSettingsSection />);
    await expect
      .element(screen.getByText(/does not expose the UI variations folder API yet/i))
      .toBeVisible();
    await screen.getByRole("button", { name: "Use custom frontend…" }).click();
    expect(chooseCustomFrontend).toHaveBeenCalledTimes(1);
  });
});
