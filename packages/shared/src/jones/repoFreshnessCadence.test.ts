import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_SERVER_SETTINGS,
  requiredScopesForServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { expect, it } from "vite-plus/test";

import { applyServerSettingsPatch } from "../serverSettings.ts";

const projectId = ProjectId.make("project");
const otherId = ProjectId.make("other");

it("changes only the project's automatic fetch", () => {
  const entry = {
    defaultAutoPull: true,
    providerInstances: { [ProviderInstanceId.make("codex_work")]: { enabled: false } },
  };
  const current = {
    ...DEFAULT_SERVER_SETTINGS,
    projectSettingsOverrides: { [projectId]: entry, [otherId]: { defaultAutoPull: false } },
  };

  const patched = applyServerSettingsPatch(current, {
    setRepoFreshnessCadence: { projectId, cadenceSeconds: 300 },
  });

  expect(patched).toEqual({
    ...applyServerSettingsPatch(current, {}),
    projectSettingsOverrides: {
      [projectId]: { ...entry, repoFreshnessCadenceSeconds: 300 },
      [otherId]: { defaultAutoPull: false },
    },
  });
});

it("needs only the permission to change settings, whatever else the project carries", () => {
  expect(
    requiredScopesForServerSettingsPatch({
      setRepoFreshnessCadence: { projectId, cadenceSeconds: 0 },
    }),
  ).toEqual([AuthSettingsWriteScope]);
});
