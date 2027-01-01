import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { AuthSettingsWriteScope, type AuthSessionState } from "@t3tools/contracts/auth";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_SIDEBAR_BUTTONS,
  type SidebarButtonLayout,
} from "@t3tools/contracts/jones/sidebarButtons";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { JonesSidebarUtilityMenu } from "../../jones/navigation/JonesSidebarUtilityMenu";
import { SidebarButtonsEditor } from "../../jones/navigation/SidebarButtonsEditor";
import { primaryServerSettingsAtom, serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarNavigationSettings } from "./SidebarNavigationSettings";

const environmentId = EnvironmentId.make("sidebar-test");
const STORAGE_KEY = "t3code.hiddenNavigationEntries";

function withHiddenOnDevice(entries: ReadonlyArray<string>): Disposable {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
  return {
    [Symbol.dispose]() {
      localStorage.removeItem(STORAGE_KEY);
    },
  };
}

function SavedLayout({
  sidebarButtons,
  connected = false,
}: {
  readonly sidebarButtons: SidebarButtonLayout;
  readonly connected?: boolean;
}) {
  const [registry] = useState(() => {
    const entry = {
      enabled: true,
      profile: Option.none(),
      target: new PrimaryConnectionTarget({
        environmentId,
        label: "Test",
        httpBaseUrl: "http://localhost:3773",
        wsBaseUrl: "ws://localhost:3773",
      }),
    };
    const seeded = { skipInitialRun: true };
    return AtomRegistry.make({
      initialValues: [
        [primaryServerSettingsAtom, { ...DEFAULT_SERVER_SETTINGS, sidebarButtons }, seeded],
        [connectionAtomRuntime.layer, Layer.effectContext(Effect.never), seeded],
        [
          environmentCatalog.catalogValueAtom,
          { isReady: true, entries: connected ? new Map([[environmentId, entry]]) : new Map() },
          seeded,
        ],
      ],
    });
  });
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

  it("hides an entry in the sidebar editor and resets the saved layout", async () => {
    // Jones replaces the device menu with a shared layout. Echo each saved patch as the server would.
    using _cleanup = withHiddenOnDevice([]);
    await page.viewport(900, 900);
    const session: AuthSessionState = {
      authenticated: true,
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "test",
      },
      scopes: [AuthSettingsWriteScope],
    };
    using _session = vi
      .spyOn(environmentSession, "sessionStateAtom")
      .mockReturnValue(Atom.make(AsyncResult.success(session)));
    using saveSettings = vi
      .spyOn(serverEnvironment.updateSettings, "run")
      .mockReturnValue(Effect.succeed(DEFAULT_SERVER_SETTINGS));
    await using screen = await render(
      <SavedLayout connected sidebarButtons={DEFAULT_SIDEBAR_BUTTONS} />,
    );
    const bar = screen.getByRole("navigation", { name: "Bar" });
    const resetButton = screen.getByRole("button", { name: "Reset sidebar buttons" });
    const original = ["Settings", "Usage", "More"];
    await expect.poll(() => buttonNames(bar.element())).toEqual(original);
    await expect.element(resetButton).not.toBeInTheDocument();
    const placement = screen.getByRole("combobox", { name: "Where to show Usage" });
    await expect.element(placement).toHaveTextContent("In the bar");
    await userEvent.click(placement);
    await userEvent.click(page.getByRole("option", { name: "Hidden", exact: true }));
    await expect.poll(() => saveSettings.mock.calls.length).toBe(1);
    expect(saveSettings.mock.calls[0]![1].environmentId).toBe(environmentId);
    const hidden = saveSettings.mock.calls[0]![1].input.patch.sidebarButtons!;
    expect(hidden).toEqual({
      bar: ["pullRequests", "uiVariations"],
      more: ["requests", "prompts", "wrapped"],
      hidden: ["usage"],
    });
    await screen.rerender(<SavedLayout connected key="hidden" sidebarButtons={hidden} />);
    await expect.element(placement).toHaveTextContent("Hidden");
    await expect.poll(() => buttonNames(bar.element())).toEqual(["Settings", "More"]);
    await expect.element(resetButton).toBeVisible();
    await userEvent.click(resetButton);
    await expect.poll(() => saveSettings.mock.calls.length).toBe(2);
    expect(saveSettings.mock.calls[1]![1].environmentId).toBe(environmentId);
    const reset = saveSettings.mock.calls[1]![1].input.patch.sidebarButtons!;
    expect(reset).toEqual(DEFAULT_SIDEBAR_BUTTONS);
    await screen.rerender(<SavedLayout connected key="reset" sidebarButtons={reset} />);
    await expect.element(placement).toHaveTextContent("In the bar");
    await expect.poll(() => buttonNames(bar.element())).toEqual(original);
    await expect.element(resetButton).not.toBeInTheDocument();
  });
});
