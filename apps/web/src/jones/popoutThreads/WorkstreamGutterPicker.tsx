import {
  openPersonalWorkstreams,
  type PersonalWorkstreamsState,
  type PersonalWorkstreamView,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { useGT } from "gt-react";
import { ChevronDownIcon, LayersIcon } from "lucide-react";
import { useState } from "react";

import { ComposerControl } from "../../components/chat/ComposerControl";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { Menu, MenuPopup, MenuRadioGroup, MenuTrigger } from "../../components/ui/menu";
import { availableComposerWorkstreams } from "../composer/newThreadWorkstream";
import { WorkstreamRadioItems } from "../composer/WorkstreamRadioItems";
import type { WorkstreamNameIconProject } from "../workstreams/WorkstreamNameIconPicker";
import { findWorkstreamNameIconProject } from "../workstreams/workstreamNameIconMenuImages";
import type { PopoutSlotName } from "./popoutSlots";
import { usePopoutSlotStore } from "./popoutSlotStore";

/**
 * The composer's Workstream button, for a gutter: it lists the same Workstreams, but choosing one
 * swaps what this gutter shows and assigns no thread. A Workstream the other gutter holds trades
 * places with this one, as it does when dropped here.
 */
export function WorkstreamGutterPicker({
  slot,
  workstream,
  state,
  nameIconProjects,
}: {
  readonly slot: PopoutSlotName;
  readonly workstream: PersonalWorkstreamView;
  readonly state: PersonalWorkstreamsState;
  readonly nameIconProjects: readonly WorkstreamNameIconProject[];
}) {
  const gt = useGT();
  const [openedAt, setOpenedAt] = useState(Date.now);
  const openWorkstream = usePopoutSlotStore((store) => store.openWorkstreamInSlot);
  const iconProject = findWorkstreamNameIconProject(nameIconProjects, workstream);
  return (
    <Menu
      onOpenChange={(open) => {
        if (open) setOpenedAt(Date.now());
      }}
    >
      <MenuTrigger
        render={
          <ComposerControl
            size="xs"
            className="min-w-0 shrink justify-start text-xs text-foreground/85"
          />
        }
        aria-label={gt`Switch Workstream: ${{ name: workstream.name }}`}
        data-jones-gutter-workstream-picker=""
      >
        {iconProject ? (
          <ProjectFavicon project={iconProject} className="size-3.5 shrink-0" />
        ) : (
          <LayersIcon aria-hidden className="size-3.5 shrink-0" />
        )}
        <span className="min-w-0 truncate">{workstream.name}</span>
        <ChevronDownIcon aria-hidden className="size-3 shrink-0" />
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuRadioGroup
          value={workstream.id}
          onValueChange={(id: string) => {
            if (id !== workstream.id) openWorkstream(slot, id);
          }}
        >
          <WorkstreamRadioItems
            workstreams={availableComposerWorkstreams(openPersonalWorkstreams(state), openedAt)}
            nameIconProjects={nameIconProjects}
          />
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}
