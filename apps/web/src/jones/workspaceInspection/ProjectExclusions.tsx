import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { Checkbox } from "~/components/ui/checkbox";

export interface ExclusionProject {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
}

export function ProjectExclusions({
  projects,
  excludedProjectIds,
  disabled,
  limit,
  onChange,
}: {
  readonly projects: readonly ExclusionProject[];
  readonly excludedProjectIds: readonly ProjectId[];
  readonly disabled: boolean;
  readonly limit: number;
  readonly onChange: (ids: readonly ProjectId[]) => void;
}) {
  const gt = useGT();
  if (projects.length === 0) return null;

  const titleCounts = new Map<string, number>();
  const rootsByTitle = new Map<string, Map<string, number>>();
  for (const { title, workspaceRoot } of projects) {
    titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
    const roots = rootsByTitle.get(title) ?? new Map<string, number>();
    roots.set(workspaceRoot, (roots.get(workspaceRoot) ?? 0) + 1);
    rootsByTitle.set(title, roots);
  }
  const excludedIds = new Set(excludedProjectIds);

  return (
    <details className="group/exclusions border-t border-border/60 pt-2 text-xs">
      <summary className="flex min-h-7 cursor-pointer list-none items-center gap-1.5 rounded-md font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 shrink-0 group-open/exclusions:rotate-90"
        />
        {excludedProjectIds.length === 0
          ? gt`Excluded projects`
          : gt`Excluded projects (${{ count: excludedProjectIds.length }})`}
      </summary>
      <ul className="mt-1 grid grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] gap-1">
        {projects.map(({ id, title, workspaceRoot }) => {
          const excluded = excludedIds.has(id);
          const sameRoot = (rootsByTitle.get(title)?.get(workspaceRoot) ?? 0) > 1;
          return (
            <li key={id} className="min-w-0">
              <label className="flex h-full min-h-9 cursor-pointer items-start gap-2 rounded-md px-2 py-2 hover:bg-accent/60 has-data-checked:bg-primary/5 has-data-disabled:cursor-default has-data-disabled:text-muted-foreground">
                <Checkbox
                  checked={excluded}
                  disabled={disabled || (!excluded && excludedProjectIds.length >= limit)}
                  onCheckedChange={(checked) =>
                    onChange(
                      checked
                        ? [...excludedProjectIds, id]
                        : excludedProjectIds.filter((item) => item !== id),
                    )
                  }
                />
                <span className="min-w-0 wrap-anywhere leading-4">
                  <bdi>{title}</bdi>
                  {(titleCounts.get(title) ?? 0) > 1 ? (
                    <span
                      dir="ltr"
                      className="mt-0.5 block font-mono text-2xs text-muted-foreground"
                    >
                      {workspaceRoot}
                      {sameRoot ? ` · ${id}` : ""}
                    </span>
                  ) : null}
                </span>
              </label>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
