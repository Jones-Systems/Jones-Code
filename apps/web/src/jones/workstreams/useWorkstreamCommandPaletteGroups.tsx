import {
  openPersonalWorkstreams,
  type PersonalWorkstreamsState,
  type PersonalWorkstreamView,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { isPersonalWorkstreamSnoozed } from "@t3tools/contracts/jones/workstreamsPersonal";
import { useLocation } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import { LayersIcon } from "lucide-react";

import {
  ITEM_ICON_CLASS,
  type CommandPaletteGroup,
  type CommandPaletteMode,
} from "../../components/CommandPalette.logic";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { isAppModalPage, useCloseAppModal } from "../../components/sidebar/mainAppLocation";
import { type MessageResolver } from "../../i18n/messages";
import { m } from "../i18n/messages";
import { requestWorkspaceFocus } from "../../lib/workspaceFocus";
import { usePersonalWorkstreams } from "../../state/workstreamsPersonal";
import { personalWorkstreamAutomaticColors, personalWorkstreamGroupColors } from "./personalRail";
import type { WorkstreamNameIconProject } from "./WorkstreamNameIconPicker";
import {
  findWorkstreamNameIconProject,
  useWorkstreamNameIconProjects,
} from "./workstreamNameIconMenuImages";
import {
  requestWorkstreamSidebarFocus,
  workstreamSidebarButtonSelector,
} from "./workstreamSidebarFocus";

const EMPTY_WORKSTREAM_GROUPS: ReadonlyArray<CommandPaletteGroup> = [];

function hasEnabledWorkstreams(state: PersonalWorkstreamsState | null | undefined): boolean {
  return (
    Array.isArray(state?.environments) &&
    Array.isArray(state.workstreams) &&
    state.environments.some((entry) => entry.status !== "update_required")
  );
}

function describeWorkstream(
  workstream: PersonalWorkstreamView,
  snoozed: boolean,
  resolve: MessageResolver,
): string {
  if (snoozed) return resolve(msg("Snoozed"));
  switch (workstream.lifecycle) {
    case "planned":
      return resolve(msg("Planned"));
    case "paused":
      return resolve(msg("Paused"));
    case "deferred":
      return resolve(msg("Deferred"));
    default:
      return resolve(msg("Focus in sidebar"));
  }
}

export function buildWorkstreamCommandPaletteGroups(
  input: {
    readonly state: PersonalWorkstreamsState;
    readonly searching: boolean;
    readonly nowMs: number;
    readonly nameIconProjects?: readonly WorkstreamNameIconProject[];
    readonly onSelectWorkstream: (workstream: PersonalWorkstreamView) => void | Promise<void>;
  },
  resolve: MessageResolver = m,
): ReadonlyArray<CommandPaletteGroup> {
  if (!input.searching || !hasEnabledWorkstreams(input.state)) {
    return EMPTY_WORKSTREAM_GROUPS;
  }
  const workstreams = openPersonalWorkstreams(input.state);
  if (workstreams.length === 0) {
    return EMPTY_WORKSTREAM_GROUPS;
  }
  const automaticColors = personalWorkstreamAutomaticColors(workstreams);
  const nameIconProjects = input.nameIconProjects ?? [];

  return [
    {
      value: "workstreams-search",
      label: resolve(msg("Workstreams")),
      items: workstreams.map((workstream) => {
        const snoozed = isPersonalWorkstreamSnoozed(workstream, input.nowMs);
        const iconProject = findWorkstreamNameIconProject(nameIconProjects, workstream);
        const color = personalWorkstreamGroupColors(
          workstream,
          automaticColors.get(workstream.id),
        ).color;
        return {
          kind: "action",
          value: `workstream:${workstream.id}`,
          searchTerms: [workstream.name],
          title: workstream.name,
          description: describeWorkstream(workstream, snoozed, resolve),
          icon: iconProject ? (
            <ProjectFavicon project={iconProject} className={ITEM_ICON_CLASS} />
          ) : (
            <LayersIcon className={ITEM_ICON_CLASS} style={{ color }} />
          ),
          run: async () => {
            await input.onSelectWorkstream(workstream);
          },
        };
      }),
    },
  ];
}

export function getWorkstreamCommandPalettePlaceholder(
  paletteMode: CommandPaletteMode,
  hasSearchableWorkstreams: boolean,
  resolve: MessageResolver = m,
): string | null {
  if (paletteMode !== "root" || !hasSearchableWorkstreams) {
    return null;
  }
  return resolve(msg("Search commands, workstreams, projects, and threads..."));
}

/**
 * Exposes open (including snoozed) personal Workstreams to the root Command Palette search.
 * Selecting one closes any blocking app modal, opens/reveals it in the sidebar, and centers it.
 */
export function useWorkstreamCommandPalette(input: {
  readonly searching: boolean;
  readonly paletteMode: CommandPaletteMode;
  readonly nowMs: number;
}): {
  readonly leadingSearchGroups: ReadonlyArray<CommandPaletteGroup>;
  readonly placeholder: string | null;
} {
  const { state } = usePersonalWorkstreams();
  const nameIconProjects = useWorkstreamNameIconProjects();
  const messages = useMessages();
  const pathname = useLocation({ select: (location) => location.pathname });
  const closeAppModal = useCloseAppModal();

  const hasSearchableWorkstreams =
    hasEnabledWorkstreams(state) && openPersonalWorkstreams(state).length > 0;
  const leadingSearchGroups = buildWorkstreamCommandPaletteGroups(
    {
      state,
      searching: input.searching,
      nowMs: input.nowMs,
      nameIconProjects,
      onSelectWorkstream: (workstream) => {
        if (isAppModalPage(pathname)) {
          void closeAppModal();
        }
        requestWorkspaceFocus({
          area: "sidebar",
          selector: `:is(${workstreamSidebarButtonSelector(workstream.id)}):not([data-profile-pane][inert] *)`,
        });
        requestWorkstreamSidebarFocus(workstream.id);
      },
    },
    messages,
  );

  return {
    leadingSearchGroups,
    placeholder: getWorkstreamCommandPalettePlaceholder(
      input.paletteMode,
      hasSearchableWorkstreams,
      messages,
    ),
  };
}
