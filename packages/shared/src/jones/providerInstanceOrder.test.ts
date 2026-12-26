import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it } from "vite-plus/test";

import { applyServerSettingsPatch } from "../serverSettings.ts";
import { withProviderInstanceOrder } from "./providerInstanceOrder.ts";

const id = (value: string) => ProviderInstanceId.make(value);
const instance = (driver: string, displayName: string): ProviderInstanceConfig => ({
  driver: ProviderDriverKind.make(driver),
  displayName,
});
const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [id("codex")]: instance("codex", "Default"),
    [id("home")]: instance("codex", "Home"),
    [id("claude-work")]: instance("claudeAgent", "Claude"),
    [id("office")]: instance("codex", "Office"),
  },
};

it("moves only the named instances, and keeps what another client saved meanwhile", () => {
  // Added and renamed on another computer after this client read the list.
  const current = applyServerSettingsPatch(settings, {
    providerInstances: {
      ...settings.providerInstances,
      [id("home")]: instance("codex", "Renamed"),
      [id("new")]: instance("codex", "New"),
    },
  });

  const { providerInstances } = applyServerSettingsPatch(current, {
    setProviderInstanceOrder: [id("office"), id("home")],
  });

  expect(Object.keys(providerInstances)).toEqual(["codex", "office", "claude-work", "home", "new"]);
  expect(providerInstances).toEqual(current.providerInstances);
});

it("does not bring back an instance that was removed meanwhile", () => {
  const { [id("office")]: _removed, ...others } = settings.providerInstances;

  const { providerInstances } = applyServerSettingsPatch(
    { ...settings, providerInstances: others },
    { setProviderInstanceOrder: [id("office"), id("home")] },
  );

  expect(Object.keys(providerInstances)).toEqual(["codex", "home", "claude-work"]);
});

it("returns the same list when it already has that order", () => {
  const { providerInstances } = settings;
  expect(withProviderInstanceOrder(providerInstances, ["home", "home", "office"])).toBe(
    providerInstances,
  );
  expect(withProviderInstanceOrder(providerInstances, [])).toBe(providerInstances);
});
