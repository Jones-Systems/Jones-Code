import type { WorkstreamContextRecord } from "@t3tools/contracts/composerContext";
import { useAtomValue } from "@effect/atom-react";
import { LayersIcon } from "lucide-react";
import { useGT } from "gt-react";
import type { CSSProperties } from "react";

import { ContextChip, ContextChipLabel } from "~/components/ContextChip";
import { ProjectFavicon } from "~/components/ProjectFavicon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { personalWorkstreamsController } from "~/state/workstreamsPersonal";
import { contextChipAccentWithHueOf } from "~/themePalette";
import { useWorkstreamNameIconProjects } from "./workstreamNameIconMenuImages";
import { requestWorkstreamSidebarFocus } from "./workstreamSidebarFocus";

function WorkstreamChipIcon({ projectKey }: { readonly projectKey: string }) {
  const nameIconProjects = useWorkstreamNameIconProjects();
  const project = nameIconProjects.find((entry) => entry.projectKey === projectKey) ?? null;
  return project ? (
    <ProjectFavicon project={project} className="size-3.5 shrink-0" />
  ) : (
    <LayersIcon aria-hidden />
  );
}

export function WorkstreamContextChip(props: {
  record: Pick<WorkstreamContextRecord, "workstreamId" | "name">;
  copyMarkdown?: string;
}) {
  const gt = useGT();
  const state = useAtomValue(personalWorkstreamsController.state);
  const workstream =
    state.workstreams.find((entry) => entry.id === props.record.workstreamId) ?? null;
  const nameIconProjectKey = workstream?.nameIcon?.projectKey ?? null;
  const name = workstream?.name.trim() || props.record.name;
  const accentColor = workstream?.color
    ? contextChipAccentWithHueOf("workstream", workstream.color)
    : undefined;
  const style = accentColor
    ? ({ "--context-chip-accent": accentColor } as CSSProperties)
    : undefined;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ContextChip
            kind="workstream"
            render={
              <button
                type="button"
                onMouseDown={(event) => {
                  // Keep focus/selection stable in the composer while allowing click to fire.
                  event.stopPropagation();
                }}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  requestWorkstreamSidebarFocus(props.record.workstreamId);
                }}
              />
            }
            aria-label={gt`Workstream, ${{ name }}`}
            data-markdown-copy={props.copyMarkdown}
            data-workstream-chip-id={props.record.workstreamId}
            className="font-semibold no-underline"
            style={style}
          >
            {nameIconProjectKey ? (
              <WorkstreamChipIcon projectKey={nameIconProjectKey} />
            ) : (
              <LayersIcon aria-hidden />
            )}
            <ContextChipLabel className="font-semibold">{name}</ContextChipLabel>
          </ContextChip>
        }
      />
      <TooltipPopup side="top">
        {workstream ? gt`Focus workstream in sidebar` : gt`Workstream no longer available`}
      </TooltipPopup>
    </Tooltip>
  );
}
