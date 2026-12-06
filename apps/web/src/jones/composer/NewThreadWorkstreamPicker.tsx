import { LayersIcon } from "lucide-react";
import { useMemo, useState } from "react";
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
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { usePersonalWorkstreams } from "../../state/workstreamsPersonal";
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
  const projectGroups = useSidebarProjectGroups();
  const projectByKey = useMemo(
    () => new Map(projectGroups.map((group) => [group.projectKey, group])),
    [projectGroups],
  );
  const [menuOpenedAt, setMenuOpenedAt] = useState(Date.now);
  const environment = state.environments.find((entry) => entry.environmentId === environmentId);
  const canAssign = environment?.confirmed === true && environment.status === "ready";
  const options = canAssign
    ? availableComposerWorkstreams(openPersonalWorkstreams(state), menuOpenedAt)
    : [];
  if (!canAssign && value === null) return null;

  const selected = state.workstreams.find(({ id }) => id === value);
  const selectedIconProject = selected?.nameIcon?.projectKey
    ? projectByKey.get(selected.nameIcon.projectKey)
    : undefined;
  const label = selected?.name ?? (value === null ? "Workstream" : "Unavailable Workstream");
  return (
    <div className="flex min-w-0 max-w-[38%] flex-initial items-center gap-1">
      {showContextDivider ? (
        <Separator orientation="vertical" className="mx-0.5 h-3.5!" data-composer-context-control />
      ) : null}
      <Menu
        onOpenChange={(open) => {
          if (open) setMenuOpenedAt(Date.now());
        }}
      >
        <MenuTrigger
          render={<ComposerControl size="xs" />}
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
              const iconProject = workstream.nameIcon?.projectKey
                ? projectByKey.get(workstream.nameIcon.projectKey)
                : undefined;
              return (
                <MenuRadioItem key={workstream.id} value={workstream.id} closeOnClick>
                  <span className="flex min-w-0 items-center gap-1.5">
                    {iconProject ? (
                      <ProjectFavicon project={iconProject} className="size-3.5 shrink-0" />
                    ) : null}
                    <span className="truncate">{workstream.name}</span>
                  </span>
                </MenuRadioItem>
              );
            })}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    </div>
  );
}
