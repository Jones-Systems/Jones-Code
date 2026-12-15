/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import {
  antigravityLimitPresentations,
  limitPresentationNow,
} from "@t3tools/shared/testing/antigravityLimitPresentation";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { UsageLimitsSection } from "../../features/usage/UsageLimitsPooled";

vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));
vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    accessibilityLabel,
  }: {
    children: ReactNode;
    accessibilityLabel: string;
  }) => (
    <button type="button" aria-label={accessibilityLabel}>
      {children}
    </button>
  ),
}));
vi.mock("react-native-svg", () => ({
  Defs: "div",
  Path: "div",
  Pattern: "div",
  Rect: "div",
  Svg: "div",
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: vi.fn() }));
vi.mock("../../components/ui/AppText", () => ({ AppText: "span" }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: "div" }));
vi.mock("../../features/settings/components/SettingsScreen", () => ({ SettingsScreen: "div" }));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsWithProvidersAtom: {} },
}));
// The real preferences load Expo's native storage, which this test environment does not run.
// Bars show what is left, the default.
vi.mock("../../state/preferences", async () => {
  const { Atom } = await import("effect/reactivity");
  return { saveMobilePreferences: vi.fn(), usageLimitsShowUsedAtom: Atom.make(false) };
});
vi.mock("../../features/home/home-route-visibility", () => ({
  useAtomValueWhileVisible: () => antigravityLimitPresentations(),
}));
vi.mock("../../features/usage/UsageLimitsSection", () => ({
  refillLabel: () => "Refills at reset",
  ResetCredits: () => null,
  resetLabels: () => null,
}));
vi.mock("../../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "light" }),
}));

it("renders one Antigravity account row with a balance per bucket, and all three Codex accounts", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  act(() =>
    root.render(
      <UsageLimitsSection
        now={limitPresentationNow}
        failedLabels={[]}
        selectedEnvironmentIds={null}
      />,
    ),
  );
  for (const label of [
    "Gemini · 5-hour",
    "Gemini · Weekly",
    "Claude and GPT · 5-hour",
    "Claude and GPT · Weekly",
  ]) {
    expect(container.textContent).toContain(label);
  }
  // The ledger shows one pressable row per account, with a balance line per bucket.
  const accountRows = (name: string) =>
    [...container.querySelectorAll("button")].filter((button) =>
      button.textContent?.startsWith(name),
    );
  const antigravity = accountRows("Google account fixture");
  expect(antigravity).toHaveLength(1);
  for (const balance of [
    "Gemini · 5-hour40% left",
    "Gemini · Weekly90% left",
    "Claude and GPT · 5-hour65% left",
    "Claude and GPT · Weekly57% left",
  ]) {
    expect(antigravity[0]!.textContent).toContain(balance);
  }
  for (const name of ["Codex fixture 1", "Codex fixture 2", "Codex fixture 3"]) {
    const rows = accountRows(name);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain("Codex session75% left");
  }
});
