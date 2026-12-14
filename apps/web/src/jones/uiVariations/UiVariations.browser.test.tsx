import { describe, expect, it, vi } from "vite-plus/test";
import type { DesktopBridge, UiVariationsSnapshot } from "@t3tools/contracts";
import { render } from "../../../test/render";
import { searchSettings } from "../../components/settings/settingsSearch";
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

  it("lists named variations, swaps to a selected variation, restores default, and opens the folder", async () => {
    let activeVariationId: string | null = null;
    const listeners = new Set<() => void>();
    const openFolder = vi.fn(async () => {});
    const select = vi.fn(async (nextId: string | null) => {
      activeVariationId = nextId;
      for (const listener of listeners) listener();
    });

    const list = vi.fn(
      async (): Promise<UiVariationsSnapshot> => ({
        variationsDir: "/Users/example/.t3/ui-variations",
        activeVariationId,
        activeCustomFrontend:
          activeVariationId === null
            ? null
            : `/Users/example/.t3/ui-variations/${activeVariationId}`,
        variations: [
          {
            id: "composer-model-picker",
            name: "Compact Model Picker & Separate Mic/Send",
            description: "Fits High effort width and puts mic left of Superwhisper.",
            directory: "/Users/example/.t3/ui-variations/composer-model-picker",
            createdAt: "2026-12-14T00:00:00.000Z",
            updatedAt: "2026-12-14T00:00:00.000Z",
            branch: "t3/fix-model-spacing-and-composer-controls",
            commit: "48feb77170",
            source: "Local preview",
          },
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
        ],
      }),
    );

    using _bridge = installDesktopBridge({
      uiVariations: {
        list,
        select,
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

    const composerButton = screen.getByRole("listitem", {
      name: /Compact Model Picker & Separate Mic\/Send/,
    });
    await composerButton.click();
    expect(select).toHaveBeenCalledWith("composer-model-picker");

    const defaultButton = screen.getByRole("listitem", { name: /Default \(Bundled\)/ });
    await expect.element(defaultButton).toBeEnabled();
    await defaultButton.click();
    expect(select).toHaveBeenCalledWith(null);

    await screen.getByRole("button", { name: "Open folder" }).click();
    expect(openFolder).toHaveBeenCalledTimes(1);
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
