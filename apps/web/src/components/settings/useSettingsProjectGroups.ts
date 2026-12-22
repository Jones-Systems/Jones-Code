import { useMessages } from "gt-react";
import { useClientSettings } from "../../hooks/useSettings";
import {
  sortLogicalProjectsByRanks,
  useProjectSortRanks,
} from "../../hooks/useSidebarProjectGroups";
import {
  orderProjectGroups,
  projectOrderBaselineSortOrder,
} from "../../jones/presentationOrder/projectOrder";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useProjects } from "../../state/entities";
import { useUiStateStore } from "../../uiStateStore";

export function useSettingsProjectGroups() {
  const projects = useProjects();
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const sortOrder = useClientSettings((settings) => settings.sidebarProjectSortOrder);
  // Jones: settings list projects in the sidebar's activity order before the saved presentation order.
  const ranks = useProjectSortRanks(projectOrderBaselineSortOrder(sortOrder), "visible");
  // Avoid object selector identities that rebuild groups and every settings row on each write.
  const sidebarProjectGroupingMode = useClientSettings(
    (settings) => settings.sidebarProjectGroupingMode,
  );
  const sidebarProjectGroupingOverrides = useClientSettings(
    (settings) => settings.sidebarProjectGroupingOverrides,
  );
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const m = useMessages();
  const labels = new Map(environments.map((entry) => [entry.environmentId, entry.label]));
  const groups = buildSidebarProjectSnapshots(
    {
      projects: projects.filter((project) => typeof project.workspaceRoot === "string"),
      settings: { sidebarProjectGroupingMode, sidebarProjectGroupingOverrides },
      primaryEnvironmentId,
      resolveEnvironmentLabel: (id) => labels.get(id) ?? null,
    },
    m,
  );
  const ordered = orderProjectGroups({
    groups: sortLogicalProjectsByRanks(groups, ranks),
    sortOrder,
    projectOrder,
  });
  const pinned = ordered.filter((group) => !group.archived && group.pinned);
  const openUnpinned = ordered.filter((group) => !group.archived && !group.pinned);
  const archived = ordered.filter((group) => group.archived);
  return [...pinned, ...openUnpinned, ...archived];
}
