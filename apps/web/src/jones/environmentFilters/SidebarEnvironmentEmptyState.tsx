import { useAtomSet } from "@effect/atom-react";
import { T } from "gt-react";
import { DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS } from "./model";
import { sidebarEnvironmentFiltersAtom } from "./state";

/** Says the environment buttons are hiding threads, and turns them all back on. */
export function SidebarEnvironmentEmptyState({
  onShowAllEnvironments,
}: {
  readonly onShowAllEnvironments?: () => void;
} = {}) {
  const setFilters = useAtomSet(sidebarEnvironmentFiltersAtom);
  return (
    <>
      <span>
        <T>No threads in the selected environments</T>
      </span>
      <button
        type="button"
        onClick={() => {
          setFilters(DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS);
          onShowAllEnvironments?.();
        }}
        className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
      >
        <T>Show all environments</T>
      </button>
    </>
  );
}
