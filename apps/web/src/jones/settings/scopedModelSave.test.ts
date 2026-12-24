/* oxlint-disable t3code/no-mock-soup-in-tests -- targetsLackingModel reads provider lists from the live connection store */
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { resolveModelPreferences } from "@t3tools/shared/serverSettings";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  resolveScopedSettingsTargets,
  type ScopedSettingsTarget,
} from "../../components/settings/scopedSettings";
import { resolveSettingsScope } from "../../components/settings/settingsScope";
import { targetsLackingModel } from "../../components/settings/useScopedModelAvailability";
import { createModelSelectionResolver } from "./modelSelectionCorrespondence";

const catalogs = vi.hoisted(() => new Map<string, readonly unknown[]>());
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  readEnvironmentProviders: ((id: string) => catalogs.get(id)) as never,
}));

const codex = ProviderDriverKind.make("codex");

function provider(instanceId: string, displayName: string, models = ["gpt-5"]): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: codex,
    displayName,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: {} })),
    slashCommands: [],
    skills: [],
  };
}

function environment(id: string, instanceId: string) {
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    connection: { phase: "connected" as const },
    serverConfig: {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: { [instanceId]: { driver: codex, enabled: true, config: {} } },
      },
    },
  };
}

const environments = [
  environment("Laptop", "codex_laptop"),
  environment("Mini", "codex_mini"),
  environment("Server", "codex_server"),
];
const targets = resolveScopedSettingsTargets(
  resolveSettingsScope({}, [], environments),
  environments,
);
const [laptop] = targets as [ScopedSettingsTarget];
const selection: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex_laptop"),
  model: "gpt-5",
};

const lacking = (patch: Parameters<typeof targetsLackingModel>[2]) =>
  targetsLackingModel(
    targets,
    laptop,
    patch,
    createModelSelectionResolver({
      representative: laptop,
      targets,
      providersByEnvironment: catalogs as never,
      settingsForDestination: (destination) => ({
        ...DEFAULT_UNIFIED_SETTINGS,
        ...destination.settings,
        ...resolveModelPreferences(destination.settings, DEFAULT_UNIFIED_SETTINGS),
      }),
    }),
  ).map((target) => target.label);

beforeEach(() => {
  catalogs.clear();
  catalogs.set("Laptop", [provider("codex_laptop", "Work")]);
  catalogs.set("Mini", [provider("codex_mini", "Work")]);
  catalogs.set("Server", [provider("codex_server", "Personal")]);
});

describe("saving a model on several environments", () => {
  it("skips only the environments without the same account's provider", () => {
    expect(lacking({ defaultModelSelection: selection })).toEqual(["Server"]);
  });

  it("skips an environment whose matching provider does not offer the model", () => {
    catalogs.set("Mini", [provider("codex_mini", "Work", ["gpt-5-mini"])]);
    expect(lacking({ defaultModelSelection: selection })).toEqual(["Mini", "Server"]);
  });

  it("leaves a loading provider list for planning to refuse", () => {
    catalogs.delete("Mini");
    expect(lacking({ defaultModelSelection: selection })).toEqual(["Server"]);
  });

  it("skips nothing for settings that hold no model", () => {
    expect(lacking({ defaultAutoPull: true })).toEqual([]);
  });
});
