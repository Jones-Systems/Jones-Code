import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_SIDEBAR_BUTTONS,
  type SidebarButtonLayout,
} from "@t3tools/contracts/jones/sidebarButtons";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { JonesSidebarUtilityMenu } from "../../jones/navigation/JonesSidebarUtilityMenu";
import { SidebarButtonsEditor } from "../../jones/navigation/SidebarButtonsEditor";
import { primaryServerSettingsAtom } from "../../state/server";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarNavigationSettings } from "./SidebarNavigationSettings";

const STORAGE_KEY = "t3code.hiddenNavigationEntries";

function withHiddenOnDevice(entries: ReadonlyArray<string>): Disposable {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
  return {
    [Symbol.dispose]() {
      localStorage.removeItem(STORAGE_KEY);
    },
  };
}

function SavedLayout({ sidebarButtons }: { readonly sidebarButtons: SidebarButtonLayout }) {
  const [registry] = useState(() =>
    AtomRegistry.make({
      initialValues: [[primaryServerSettingsAtom, { ...DEFAULT_SERVER_SETTINGS, sidebarButtons }]],
    }),
  );
  return (
    <RegistryContext value={registry}>
      <SidebarProvider>
        <SidebarNavigationSettings />
        <nav aria-label="Bar" style={{ width: 340 }}>
          <JonesSidebarUtilityMenu />
        </nav>
      </SidebarProvider>
    </RegistryContext>
  );
}

const buttonNames = (region: Element) =>
  Array.from(region.querySelectorAll("button"), (button) => button.getAttribute("aria-label"));

describe("SidebarNavigationSettings", () => {
  it("moves, reorders and hides buttons in the editor", async () => {
    await page.viewport(900, 700);
    const changes: SidebarButtonLayout[] = [];
    function Editor() {
      const [layout, setLayout] = useState(DEFAULT_SIDEBAR_BUTTONS);
      return (
        <SidebarButtonsEditor
          layout={layout}
          onChange={(next) => {
            changes.push(next);
            setLayout(next);
          }}
        />
      );
    }
    await using screen = await render(<Editor />);
    const place = async (name: string, target: string) => {
      await userEvent.click(screen.getByRole("combobox", { name: `Where to show ${name}` }));
      await userEvent.click(page.getByRole("option", { name: target, exact: true }));
    };

    await expect
      .element(screen.getByRole("button", { name: "Move Pull Requests earlier" }))
      .toBeDisabled();
    await expect
      .element(screen.getByRole("button", { name: "Move UI Variations later" }))
      .toBeDisabled();
    await place("Prompts", "In the bar");
    await userEvent.click(screen.getByRole("button", { name: "Move Prompts earlier" }));
    await place("Usage", "Hidden");
    await expect
      .element(screen.getByRole("region", { name: "Hidden" }).getByText("Usage"))
      .toBeVisible();
    expect(changes).toEqual([
      {
        bar: ["pullRequests", "usage", "uiVariations", "prompts"],
        more: ["requests", "wrapped"],
        hidden: [],
      },
      {
        bar: ["pullRequests", "usage", "prompts", "uiVariations"],
        more: ["requests", "wrapped"],
        hidden: [],
      },
      {
        bar: ["pullRequests", "prompts", "uiVariations"],
        more: ["requests", "wrapped"],
        hidden: ["usage"],
      },
    ]);
  });

  it("shows the saved layout in the sidebar and offers a reset", async () => {
    using _device = withHiddenOnDevice([]);
    await page.viewport(900, 900);
    await using screen = await render(
      <SavedLayout
        sidebarButtons={{
          bar: ["wrapped", "usage"],
          more: ["prompts", "uiVariations"],
          hidden: ["requests", "pullRequests"],
        }}
      />,
    );
    const bar = screen.getByRole("navigation", { name: "Bar" });
    await expect
      .poll(() => buttonNames(bar.element()))
      .toEqual(["Settings", "Wrapped 2026", "Usage", "More"]);
    await expect
      .element(screen.getByRole("button", { name: "Reset sidebar buttons" }))
      .toBeVisible();
    await userEvent.click(bar.getByRole("button", { name: "More" }));
    await expect.element(page.getByRole("menuitem", { name: "Prompts" })).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: "UI Variations" })).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: "Requests" })).not.toBeInTheDocument();
  });

  it("removes an empty More menu", async () => {
    using _device = withHiddenOnDevice([]);
    await using screen = await render(
      <SavedLayout
        sidebarButtons={{
          bar: ["usage"],
          more: [],
          hidden: ["pullRequests", "uiVariations", "requests", "prompts", "wrapped"],
        }}
      />,
    );
    const bar = screen.getByRole("navigation", { name: "Bar" });
    await expect.poll(() => buttonNames(bar.element())).toEqual(["Settings", "Usage"]);
  });

  it("keeps a button hidden on this device hidden and lets it be reset", async () => {
    using _device = withHiddenOnDevice(["usage"]);
    await using screen = await render(<SavedLayout sidebarButtons={DEFAULT_SIDEBAR_BUTTONS} />);
    const bar = screen.getByRole("navigation", { name: "Bar" });
    await expect.poll(() => buttonNames(bar.element())).toEqual(["Settings", "More"]);
    await expect
      .element(screen.getByRole("button", { name: "Reset sidebar buttons" }))
      .toBeVisible();
  });
});
