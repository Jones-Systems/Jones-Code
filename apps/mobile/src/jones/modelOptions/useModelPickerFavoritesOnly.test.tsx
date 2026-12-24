/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { RegistryContext } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type * as Atom from "effect/reactivity/Atom";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import type { Preferences } from "../../persistence/mobile-preferences";

const harness = vi.hoisted(() => ({
  saved: [] as Array<Partial<Preferences>>,
  preferencesAtom: null as Atom.Writable<AsyncResult.AsyncResult<Preferences>> | null,
}));

vi.mock("../../state/preferences", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const preferencesAtom = Atom.make<AsyncResult.AsyncResult<Preferences>>(AsyncResult.success({}));
  harness.preferencesAtom = preferencesAtom;
  return {
    mobilePreferencesAtom: preferencesAtom,
    saveMobilePreferences: {},
  };
});

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async (value: Partial<Preferences>) => {
    harness.saved.push(value);
    return { _tag: "Success", value: undefined };
  },
}));

import type { ModelOption } from "../../lib/modelOptions";
import {
  resolveInitialModelPickerRail,
  useModelPickerFavoritesOnly,
} from "./useModelPickerFavoritesOnly";

function renderHook(registry: AtomRegistry.AtomRegistry) {
  let state: readonly [boolean | undefined, (next: boolean) => void] | undefined;
  function Probe() {
    const result = useModelPickerFavoritesOnly();
    useLayoutEffect(() => {
      state = result;
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  act(() => {
    root.render(
      <RegistryContext.Provider value={registry}>
        <Probe />
      </RegistryContext.Provider>,
    );
  });

  return {
    get favoritesOnly() {
      return state![0];
    },
    setFavoritesOnly(next: boolean) {
      act(() => {
        state![1](next);
      });
    },
    unmount() {
      act(() => root.unmount());
    },
  };
}

describe("useModelPickerFavoritesOnly", () => {
  it("persists enabling and disabling Favorites only across mounts", () => {
    harness.saved = [];
    const preferencesAtom = harness.preferencesAtom!;
    const registry = AtomRegistry.make();
    registry.set(preferencesAtom, AsyncResult.success({}));

    const firstOpen = renderHook(registry);
    expect(firstOpen.favoritesOnly).toBeUndefined();

    firstOpen.setFavoritesOnly(true);
    expect(firstOpen.favoritesOnly).toBe(true);
    expect(harness.saved).toEqual([{ modelPickerFavoritesOnly: true }]);
    firstOpen.unmount();

    registry.set(preferencesAtom, AsyncResult.success({ modelPickerFavoritesOnly: true }));
    const secondOpen = renderHook(registry);
    expect(secondOpen.favoritesOnly).toBe(true);

    secondOpen.setFavoritesOnly(false);
    expect(secondOpen.favoritesOnly).toBe(false);
    expect(harness.saved).toEqual([
      { modelPickerFavoritesOnly: true },
      { modelPickerFavoritesOnly: false },
    ]);
    secondOpen.unmount();

    registry.set(preferencesAtom, AsyncResult.success({ modelPickerFavoritesOnly: false }));
    const thirdOpen = renderHook(registry);
    expect(thirdOpen.favoritesOnly).toBe(false);
    thirdOpen.unmount();
  });

  it("updates local filter state immediately even before preferences finish loading", () => {
    harness.saved = [];
    const preferencesAtom = harness.preferencesAtom!;
    const registry = AtomRegistry.make();
    registry.set(preferencesAtom, AsyncResult.initial());

    const view = renderHook(registry);
    expect(view.favoritesOnly).toBeUndefined();

    view.setFavoritesOnly(true);
    expect(view.favoritesOnly).toBe(true);
    expect(harness.saved).toEqual([{ modelPickerFavoritesOnly: true }]);
    view.unmount();
  });

  it("does not save again when the rail choice is unchanged", () => {
    harness.saved = [];
    const preferencesAtom = harness.preferencesAtom!;
    const registry = AtomRegistry.make();
    registry.set(preferencesAtom, AsyncResult.success({ modelPickerFavoritesOnly: true }));

    const view = renderHook(registry);
    view.setFavoritesOnly(true);
    expect(harness.saved).toEqual([]);
    view.unmount();
  });
});

describe("resolveInitialModelPickerRail", () => {
  const favorite = (overrides: Partial<ModelOption> = {}) =>
    ({ key: "codex:gpt", ...overrides }) as unknown as ModelOption;
  const rails = { favoritesRail: ":favorites", appliedProviderRail: "codex" };

  it("opens Favorites for a saved true preference with a usable favorite", () => {
    expect(
      resolveInitialModelPickerRail({
        ...rails,
        savedFavoritesOnly: true,
        favorites: [favorite({ isRetired: true }), favorite()],
      }),
    ).toBe(":favorites");
  });

  it("opens the applied provider when every saved favorite is retired or unavailable", () => {
    expect(
      resolveInitialModelPickerRail({
        ...rails,
        savedFavoritesOnly: true,
        favorites: [favorite({ isRetired: true }), favorite({ isUnavailable: true })],
      }),
    ).toBe("codex");
  });

  it("opens the applied provider for a saved false preference", () => {
    expect(
      resolveInitialModelPickerRail({
        ...rails,
        savedFavoritesOnly: false,
        favorites: [favorite()],
      }),
    ).toBe("codex");
  });

  it("follows upstream's default when no rail was ever chosen", () => {
    expect(
      resolveInitialModelPickerRail({
        ...rails,
        savedFavoritesOnly: undefined,
        favorites: [favorite()],
      }),
    ).toBe(":favorites");
    expect(
      resolveInitialModelPickerRail({ ...rails, savedFavoritesOnly: undefined, favorites: [] }),
    ).toBe("codex");
  });
});
