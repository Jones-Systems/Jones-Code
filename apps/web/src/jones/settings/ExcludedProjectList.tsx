import type { ProjectId } from "@t3tools/contracts";

import { Checkbox } from "../../components/ui/checkbox";

/**
 * Checkbox list of an environment's projects that a linked-environment policy leaves out. Shared
 * by the inbound worktree access, worktree publish and history mirror policies so each peer row
 * lists exclusions the same way.
 */
export function ExcludedProjectList({
  projects,
  excludedProjectIds,
  limit,
  disabled,
  onChange,
}: {
  readonly projects: readonly { readonly id: ProjectId; readonly title: string }[];
  readonly excludedProjectIds: readonly ProjectId[];
  /** The most projects the policy may exclude; further projects stay unchecked and disabled. */
  readonly limit?: number;
  readonly disabled: boolean;
  readonly onChange: (excludedProjectIds: readonly ProjectId[]) => void;
}) {
  return (
    <ul className="grid gap-x-4 gap-y-1.5 text-xs text-foreground sm:grid-cols-2">
      {projects.map((project) => {
        const excluded = excludedProjectIds.includes(project.id);
        return (
          <li key={project.id} className="min-w-0">
            <label className="flex min-h-6 items-center gap-2">
              <Checkbox
                checked={excluded}
                disabled={
                  disabled ||
                  (!excluded && limit !== undefined && excludedProjectIds.length >= limit)
                }
                onCheckedChange={(checked) =>
                  onChange(
                    checked === true
                      ? [...excludedProjectIds, project.id]
                      : excludedProjectIds.filter((id) => id !== project.id),
                  )
                }
              />
              <span className="min-w-0 truncate">{project.title}</span>
            </label>
          </li>
        );
      })}
    </ul>
  );
}
