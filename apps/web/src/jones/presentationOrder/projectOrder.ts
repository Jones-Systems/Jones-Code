import type { SidebarProjectSortOrder } from "@t3tools/contracts/settings";
import {
  deriveLogicalProjectKeyFromSettings,
  getProjectOrderKey,
} from "@t3tools/client-runtime/state/project-grouping";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import type { Project } from "../../types";
import { legacyProjectCwdPreferenceKey } from "../../uiStateStore";

function projectPreferenceIds(project: Project): string[] {
  return [
    ...new Set([
      getProjectOrderKey(project),
      legacyProjectCwdPreferenceKey(project.workspaceRoot),
      deriveLogicalProjectKeyFromSettings(project, {
        sidebarProjectGroupingMode: "repository",
        sidebarProjectGroupingOverrides: {},
      }),
      deriveLogicalProjectKeyFromSettings(project, {
        sidebarProjectGroupingMode: "repository_path",
        sidebarProjectGroupingOverrides: {},
      }),
    ]),
  ];
}

export function groupPreferenceIds(group: SidebarProjectSnapshot): string[] {
  return [...new Set([group.projectKey, ...group.memberProjects.flatMap(projectPreferenceIds)])];
}

/** Manual order ranks saved keys over the updated_at activity order; others keep their own. */
export function projectOrderBaselineSortOrder(
  sortOrder: SidebarProjectSortOrder,
): Exclude<SidebarProjectSortOrder, "manual"> {
  return sortOrder === "manual" ? "updated_at" : sortOrder;
}

/**
 * Applies the saved Jones presentation order to `groups`, which must already be in the activity
 * order for {@link projectOrderBaselineSortOrder}.
 */
export function orderProjectGroups(input: {
  groups: readonly SidebarProjectSnapshot[];
  sortOrder: SidebarProjectSortOrder;
  projectOrder: readonly string[];
}): SidebarProjectSnapshot[] {
  const baseline = [...input.groups];
  if (input.projectOrder.length === 0) return baseline;
  const ranks = new Map(input.projectOrder.map((key, index) => [key, index]));
  // Exact keys distinguish root/subdirectory groups that share a repository alias.
  const rank = (group: SidebarProjectSnapshot) =>
    ranks.get(group.projectKey) ??
    Math.min(...groupPreferenceIds(group).map((key) => ranks.get(key) ?? Infinity));

  if (input.sortOrder === "manual") {
    const ordered = baseline.filter((group) => !group.isScratch).sort((a, b) => rank(a) - rank(b));
    let index = 0;
    return baseline.map((group) => (group.isScratch ? group : ordered[index++]!));
  }

  // Outside manual mode, keep activity/creation order for unpinned projects while
  // honoring any explicit drag-reordered positions among pinned projects.
  const orderedPinned = baseline
    .filter((group) => !group.isScratch && group.pinned)
    .sort((a, b) => rank(a) - rank(b));
  if (orderedPinned.length < 2) return baseline;
  let pinnedIndex = 0;
  return baseline.map((group) =>
    !group.isScratch && group.pinned ? orderedPinned[pinnedIndex++]! : group,
  );
}

// Keep slots for absent environments: a partial snapshot must not erase their saved order.
export function mergeVisibleOrder(
  stored: readonly string[],
  visibleKeys: readonly string[],
  preferenceIds: (key: string) => readonly string[] = (key) => [key],
): string[] {
  const groupByAlias = new Map<string, string>();
  for (const key of visibleKeys) {
    for (const alias of preferenceIds(key)) {
      if (!groupByAlias.has(alias)) groupByAlias.set(alias, key);
    }
  }
  for (const key of visibleKeys) groupByAlias.set(key, key);
  const seen = new Set<string>();
  const result: string[] = [];
  let index = 0;
  for (const key of stored) {
    const group = groupByAlias.get(key);
    if (group === undefined) {
      result.push(key);
    } else if (!seen.has(group)) {
      seen.add(group);
      result.push(visibleKeys[index++]!);
    }
  }
  result.push(...visibleKeys.slice(index));
  return [...new Set(result)];
}

/** A pinned reorder can replace legacy aliases, but must preserve other groups' exact keys. */
export function mergePinnedProjectOrder(
  stored: readonly string[],
  pinnedKeys: readonly string[],
  groupsByKey: ReadonlyMap<string, SidebarProjectSnapshot>,
): string[] {
  return mergeVisibleOrder(stored, pinnedKeys, (key) => {
    const group = groupsByKey.get(key);
    return group
      ? groupPreferenceIds(group).filter((id) => id === key || !groupsByKey.has(id))
      : [key];
  });
}
