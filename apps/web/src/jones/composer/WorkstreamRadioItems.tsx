import type { PersonalWorkstreamView } from "@t3tools/client-runtime/jones/workstreams/personal";

import { ProjectFavicon } from "../../components/ProjectFavicon";
import { MenuRadioItem, MenuRadioItemIndicator } from "../../components/ui/menu";
import type { WorkstreamNameIconProject } from "../workstreams/WorkstreamNameIconPicker";
import { findWorkstreamNameIconProject } from "../workstreams/workstreamNameIconMenuImages";

/** One menu row per Workstream, with its icon, for a radio group keyed by Workstream ID. */
export function WorkstreamRadioItems({
  workstreams,
  nameIconProjects,
}: {
  readonly workstreams: readonly PersonalWorkstreamView[];
  readonly nameIconProjects: readonly WorkstreamNameIconProject[];
}) {
  return workstreams.map((workstream) => {
    const iconProject = findWorkstreamNameIconProject(nameIconProjects, workstream);
    return (
      <MenuRadioItem key={workstream.id} value={workstream.id} closeOnClick>
        <span className="flex min-w-0 items-center gap-2">
          <span className="flex w-3.5 shrink-0 items-center justify-center">
            <MenuRadioItemIndicator />
          </span>
          {iconProject ? (
            <ProjectFavicon project={iconProject} className="size-4 shrink-0" />
          ) : null}
          <span className="min-w-0 flex-1 truncate">{workstream.name}</span>
        </span>
      </MenuRadioItem>
    );
  });
}
