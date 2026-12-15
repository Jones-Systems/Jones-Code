import type { WorkstreamNameIconProject } from "./WorkstreamNameIconPicker";

export const WORKSTREAM_NAME_ICON_VISIBLE_LIMIT = 10;

function normalizedProjectNameKey(displayName: string): string {
  return displayName.trim().toLowerCase();
}

/**
 * Collapses duplicate project display names in the Workstream icon menu so each
 * repo name appears once. When one of the duplicates matches the currently
 * selected `projectKey`, that exact entry is kept as the representative;
 * otherwise the first (highest-priority: pinned, then most active) entry wins.
 */
export function dedupeWorkstreamNameIconProjects<T extends WorkstreamNameIconProject>(
  projects: readonly T[],
  selectedKey: string | null,
): T[] {
  const indexByName = new Map<string, number>();
  const deduped: T[] = [];

  for (const project of projects) {
    const nameKey = normalizedProjectNameKey(project.displayName);
    const existingIndex = indexByName.get(nameKey);
    if (existingIndex === undefined) {
      indexByName.set(nameKey, deduped.length);
      deduped.push(project);
    } else if (selectedKey !== null && project.projectKey === selectedKey) {
      deduped[existingIndex] = project;
    }
  }

  return deduped;
}

/**
 * Splits deduplicated Workstream icon projects into a concise top-N primary list
 * and an overflow list for the "More projects…" submenu. If the currently
 * selected project is beyond the limit, it is promoted into the primary list so
 * the active checkmark stays immediately visible.
 */
export function partitionWorkstreamNameIconProjects<T extends WorkstreamNameIconProject>(
  projects: readonly T[],
  selectedKey: string | null,
  limit: number = WORKSTREAM_NAME_ICON_VISIBLE_LIMIT,
): { readonly primary: T[]; readonly overflow: T[] } {
  const deduped = dedupeWorkstreamNameIconProjects(projects, selectedKey);
  if (deduped.length <= limit) {
    return { primary: deduped, overflow: [] };
  }

  const primary = deduped.slice(0, limit);
  const overflow = deduped.slice(limit);

  if (selectedKey !== null) {
    const overflowIndex = overflow.findIndex((project) => project.projectKey === selectedKey);
    if (overflowIndex !== -1) {
      const [selectedProject] = overflow.splice(overflowIndex, 1);
      if (selectedProject) {
        primary.push(selectedProject);
      }
    }
  }

  return { primary, overflow };
}
