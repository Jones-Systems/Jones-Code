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
  const ordered = orderProjectGroups({
    groups: buildSidebarProjectSnapshots({
      projects: projects.filter((project) => typeof project.workspaceRoot === "string"),
      settings: { sidebarProjectGroupingMode, sidebarProjectGroupingOverrides },
      primaryEnvironmentId,
      resolveEnvironmentLabel: (id) => labels.get(id) ?? null,
    }),
    threads,
    sortOrder,
    projectOrder,
    delegatedUnderParent,
  });
  const pinned = ordered.filter((group) => !group.archived && group.pinned);
  const openUnpinned = ordered.filter((group) => !group.archived && !group.pinned);
  const archived = ordered.filter((group) => group.archived);
  return [...pinned, ...openUnpinned, ...archived];
}
