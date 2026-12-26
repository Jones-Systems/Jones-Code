import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectSettingsOverrides, ServerSettings } from "@t3tools/contracts/settings";

/** `settings` with only this project's automatic fetch changed; its other settings stay. */
export function withRepoFreshnessCadence(
  settings: ServerSettings,
  projectId: ProjectId,
  cadenceSeconds: NonNullable<ProjectSettingsOverrides["repoFreshnessCadenceSeconds"]>,
): ServerSettings {
  return {
    ...settings,
    projectSettingsOverrides: {
      ...settings.projectSettingsOverrides,
      [projectId]: {
        ...settings.projectSettingsOverrides[projectId],
        repoFreshnessCadenceSeconds: cadenceSeconds,
      },
    },
  };
}
