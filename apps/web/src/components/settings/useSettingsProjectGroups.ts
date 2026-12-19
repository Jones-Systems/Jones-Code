import { useMessages } from "gt-react";
import { useClientSettings } from "../../hooks/useSettings";
import { orderProjectGroups } from "../../jones/presentationOrder/projectOrder";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useDelegatedUnderParent, useProjects, useQuietThreadShells } from "../../state/entities";
import { useUiStateStore } from "../../uiStateStore";

export function useSettingsProjectGroups() {
  const projects = useProjects();
  const threads = useQuietThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const sortOrder = useClientSettings((settings) => settings.sidebarProjectSortOrder);
  // Avoid object selector identities that rebuild groups and every settings row on each write.
  const sidebarProjectGroupingMode = useClientSettings(
    (settings) => settings.sidebarProjectGroupingMode,
  );
  const sidebarProjectGroupingOverrides = useClientSettings(
    (settings) => settings.sidebarProjectGroupingOverrides,
  );
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const labels = new Map(environments.map((entry) => [entry.environmentId, entry.label]));
  const m = useMessages();
  return buildSidebarProjectSnapshots(
    {
      projects,
      settings: { sidebarProjectGroupingMode, sidebarProjectGroupingOverrides },
      primaryEnvironmentId,
      resolveEnvironmentLabel: (id) => labels.get(id) ?? null,
    },
    m,
  ).sort((a, b) => a.displayName.localeCompare(b.displayName));
}
