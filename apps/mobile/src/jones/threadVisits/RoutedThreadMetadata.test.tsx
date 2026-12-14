/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { getThreadListV2RowAppearance as getIOSRowAppearance } from "../../features/threads/thread-list-v2-row-appearance";
import { getThreadListV2RowAppearance as getAndroidRowAppearance } from "../../features/threads/thread-list-v2-row-appearance.android";
import { getMobileThemeVariables, DEFAULT_MOBILE_THEME_ID } from "../../lib/mobileTheme";
import { ThreadRowEnvironmentMetadata } from "./RoutedThreadMetadata";

vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: () => <i aria-hidden="true" />,
}));

it.each([
  ["iOS", getIOSRowAppearance],
  ["Android", getAndroidRowAppearance],
] as const)(
  "fills the %s card and provider stack with the same routed surface",
  (_, appearance) => {
    const theme = getMobileThemeVariables(DEFAULT_MOBILE_THEME_ID, "light");
    const ordinary = appearance(theme, true, false);
    const selected = appearance(theme, true, true);
    const routed = appearance(theme, true, false, true, "#A236C7");
    const neutral = appearance(theme, true, false, true, null);

    expect(routed.cardStyle?.backgroundColor).toBe(routed.providerIconSurfaceColor);
    expect(routed.providerIconSurfaceColor).toMatch(/^#[\da-f]{6}$/i);
    expect(routed.providerIconSurfaceColor).not.toBe(ordinary.providerIconSurfaceColor);
    expect(routed.providerIconSurfaceColor).not.toBe(neutral.providerIconSurfaceColor);
    expect(selected.providerIconSurfaceColor).not.toBe(routed.providerIconSurfaceColor);
    expect(appearance(theme, true, true, true, "#A236C7").cardStyle).toEqual(selected.cardStyle);
  },
);

it("shows Routed immediately beside Laptop, or alone if location is omitted", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: vi.unstubAllGlobals };
  const container = document.createElement("div");
  const root = createRoot(container);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  const render = (label: string | null, routedUnseen: boolean) =>
    act(() => {
      root.render(
        <ThreadRowEnvironmentMetadata
          label={label}
          machine="laptop"
          compact={false}
          machineIconSize={14}
          iconClassName=""
          textClassName=""
          routedUnseen={routedUnseen}
        />,
      );
    });
  const visibleLabels = () =>
    Array.from(container.querySelectorAll("span"), (node) => node.textContent);

  render("Laptop", true);
  expect(visibleLabels()).toEqual(["Laptop", "Routed"]);
  render(null, true);
  expect(visibleLabels()).toEqual(["Routed"]);
  expect(container.querySelector("i")).toBeNull();
  render("Laptop", false);
  expect(visibleLabels()).toEqual(["Laptop"]);
});
