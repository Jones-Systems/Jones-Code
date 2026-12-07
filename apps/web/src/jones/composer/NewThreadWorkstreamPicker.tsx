import { LayersIcon } from "lucide-react";
import { useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts";
import { openPersonalWorkstreams } from "@t3tools/client-runtime/jones/workstreams/personal";
import { ComposerContextLabel } from "../../components/ComposerContextLabel";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { ComposerControl } from "../../components/chat/ComposerControl";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../../components/ui/menu";
import { Separator } from "../../components/ui/separator";
import { usePersonalWorkstreams } from "../../state/workstreamsPersonal";
import { workstreamAssignDropHandlers } from "../workstreams/workstreamReferenceDrop";
import {
  findWorkstreamNameIconProject,
  useWorkstreamNameIconProjects,
} from "../workstreams/workstreamNameIconMenuImages";
import { availableComposerWorkstreams } from "./newThreadWorkstream";

const NO_WORKSTREAM = "";

export function NewThreadWorkstreamPicker({
  environmentId,
  value,
  onChange,
  disabled,
  showContextDivider = false,
}: {
  environmentId: EnvironmentId;
  value: string | null;
  onChange: (value: string | null) => void;
  disabled: boolean;
  showContextDivider?: boolean;
}) {
  const { state } = usePersonalWorkstreams();
  const nameIconProjects = useWorkstreamNameIconProjects();
  const [menuOpenedAt, setMenuOpenedAt] = useState(Date.now);
  const environment = state.environments.find((entry) => entry.environmentId === environmentId);
  const canAssign = environment?.confirmed === true && environment.status === "ready";
  const options = canAssign
    ? availableComposerWorkstreams(openPersonalWorkstreams(state), menuOpenedAt)
    : [];

  const selected = state.workstreams.find(({ id }) => id === value);
  const selectedIconProject = findWorkstreamNameIconProject(nameIconProjects, selected);
  const label = selected?.name ?? (value === null ? "Workstream" : "Unavailable Workstream");
  const menu =
    canAssign || value !== null ? (
      <Menu
        onOpenChange={(open) => {
          if (open) setMenuOpenedAt(Date.now());
        }}
      >
        <MenuTrigger
          render={
            <ComposerControl
              size="xs"
              className="in-data-[workstream-assign-over]:text-foreground"
            />
          }
          className="min-w-0 shrink justify-start"
          aria-label={value === null ? "Workstream for new thread" : `Workstream: ${label}`}
          disabled={disabled}
          data-composer-context-control
        >
          {selectedIconProject ? (
            <ProjectFavicon project={selectedIconProject} className="size-3.5 shrink-0" />
          ) : (
            <LayersIcon aria-hidden />
          )}
          <ComposerContextLabel>{label}</ComposerContextLabel>
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuRadioGroup
            value={value ?? NO_WORKSTREAM}
            onValueChange={(id) => onChange(id || null)}
          >
            <MenuRadioItem value={NO_WORKSTREAM} closeOnClick>
              No Workstream
            </MenuRadioItem>
            {options.map((workstream) => {
              const iconProject = findWorkstreamNameIconProject(nameIconProjects, workstream);
              return (
                <MenuRadioItem key={workstream.id} value={workstream.id} closeOnClick>
                  {iconProject ? (
                    <ProjectFavicon project={iconProject} className="size-3.5 shrink-0" />
                  ) : null}
                  {workstream.name}
                </MenuRadioItem>
              );
            })}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    ) : null;
  if (menu === null) return null;

  const assignDropHandlers = workstreamAssignDropHandlers({
    canDrop: (reference) =>
      !disabled &&
      canAssign &&
      availableComposerWorkstreams(openPersonalWorkstreams(state), Date.now()).some(
        ({ id }) => id === reference.id,
      ),
    assign: (reference) => onChange(reference.id),
  });
  return (
    <div className="flex min-w-0 max-w-[38%] flex-initial items-center gap-1">
      {showContextDivider ? (
        <Separator orientation="vertical" className="mx-0.5 h-3.5!" data-composer-context-control />
      ) : null}
      <div
        className="flex min-w-0 max-w-full flex-initial items-center rounded-(--control-radius) data-[workstream-assign-over]:bg-accent/60 data-[workstream-assign-over]:ring-1 data-[workstream-assign-over]:ring-inset data-[workstream-assign-over]:ring-primary/70 forced-colors:data-[workstream-assign-over]:outline forced-colors:data-[workstream-assign-over]:outline-2 forced-colors:data-[workstream-assign-over]:-outline-offset-2 forced-colors:data-[workstream-assign-over]:outline-current"
        {...assignDropHandlers}
      >
        {menu}
      </div>
    </div>
  );
}
