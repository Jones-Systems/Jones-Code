import type {
  PersonalWorkstreamsController,
  PersonalWorkstreamsState,
  PersonalWorkstreamView,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SidebarProfile } from "@t3tools/contracts/jones/sidebarProfiles";
import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import type { ComponentProps } from "react";

import { ComposerControl } from "../../components/chat/ComposerControl";
import { Menu, MenuPopup, MenuTrigger } from "../../components/ui/menu";
import { usePersonalWorkstreams } from "../../state/workstreamsPersonal";
import {
  SidebarAppearanceProvider,
  useSidebarAppearanceHost,
} from "../sidebarAppearance/useSidebarAppearanceHost";
import { profileColors } from "../sidebarProfiles/presentation";
import { ProfileRadioItems } from "../sidebarProfiles/ProfileRadioItems";
import { ProfileSwatch } from "../sidebarProfiles/ProfileSwatch";
import type { PersonalStatusFilter } from "../workstreams/personalStatusFilter";
import { PersonalStatusPill } from "../workstreams/PersonalStatusPill";
import { finishWorkstreamReferenceDrag } from "../workstreams/workstreamReferenceDrop";
import { GutterThreadList, GutterWorkstreamCard } from "./GutterWorkstreamCard";
import type { PopoutSlotName } from "./popoutSlots";
import { usePopoutSlotStore } from "./popoutSlotStore";
import type { ProfileGutterRoster } from "./profileGutterModel";
import { useGutterNewThread } from "./useGutterNewThread";
import { useWorkstreamGutterDrop } from "./useWorkstreamGutterDrop";
import { useWorkstreamGutterRows } from "./useWorkstreamGutterRows";

/** Swaps the profile this gutter shows. The main sidebar keeps its own. */
function ProfileGutterPicker({
  slot,
  profile,
  profiles,
}: {
  readonly slot: PopoutSlotName;
  readonly profile: SidebarProfile;
  readonly profiles: readonly SidebarProfile[];
}) {
  const gt = useGT();
  const openProfile = usePopoutSlotStore((store) => store.openProfileInSlot);
  return (
    <Menu>
      <MenuTrigger
        render={
          <ComposerControl
            size="xs"
            className="min-w-0 shrink justify-start text-xs text-foreground/85"
          />
        }
        aria-label={gt`Switch profile: ${{ name: profile.name }}`}
        data-jones-gutter-profile-picker=""
      >
        <ProfileSwatch color={profileColors(profiles).get(profile.id)!} icon={profile.icon} />
        <span className="min-w-0 truncate">{profile.name}</span>
        <ChevronDownIcon aria-hidden className="size-3 shrink-0" />
      </MenuTrigger>
      <MenuPopup align="start">
        <ProfileRadioItems
          profiles={profiles}
          value={profile.id}
          allowUnassigned={false}
          onChange={(id) => {
            if (id !== null && id !== profile.id) openProfile(slot, id);
          }}
        />
      </MenuPopup>
    </Menu>
  );
}

/** One Workstream of the profile. Each takes dropped threads itself, so a drop names its group. */
function ProfileWorkstreamSection({
  workstream,
  state,
  controller,
  ...card
}: Omit<ComponentProps<typeof GutterWorkstreamCard>, "dropTarget" | "controller"> & {
  readonly workstream: PersonalWorkstreamView;
  readonly state: PersonalWorkstreamsState;
  readonly controller: PersonalWorkstreamsController;
}) {
  const { attach, joining } = useWorkstreamGutterDrop({
    workstreamId: workstream.id,
    members: card.roster.members,
    state,
    controller,
  });
  return (
    <div
      ref={attach}
      data-thread-title-sidebar=""
      data-workstream-group-slot={workstream.id}
      className="relative py-1"
    >
      <GutterWorkstreamCard
        {...card}
        workstream={workstream}
        controller={controller}
        dropTarget={joining}
      />
    </div>
  );
}

/**
 * The sidebar of a profile gutter: the profile's loose threads, then the main sidebar's own card
 * for each of its Workstreams. Picking a thread or a profile here never moves the main chat or the
 * main sidebar.
 */
export function ProfileGutterSidebar({
  slot,
  profile,
  profiles,
  roster,
  filter,
  onFilterChange,
  activeThreadRef,
  onSelect,
}: {
  readonly slot: PopoutSlotName;
  readonly profile: SidebarProfile;
  readonly profiles: readonly SidebarProfile[];
  readonly roster: ProfileGutterRoster;
  readonly filter: PersonalStatusFilter;
  readonly onFilterChange: (filter: PersonalStatusFilter | null) => void;
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly onSelect: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const appearance = useSidebarAppearanceHost();
  const { controller, state } = usePersonalWorkstreams();
  const renderRow = useWorkstreamGutterRows({ activeThreadRef, onSelect });
  const { nameIconProjects, newThreadAction } = useGutterNewThread(state, activeThreadRef);
  return (
    <SidebarAppearanceProvider host={appearance}>
      <div
        {...appearance.scopeProps}
        // The Workstream gutter's marker, so scrolling and focus treat both sidebars alike.
        data-jones-popout-workstream-sidebar=""
        data-jones-popout-profile-sidebar={profile.id}
        data-jones-thread-board=""
        aria-label={gt`Profile`}
        className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-y-auto px-2 py-1 text-sidebar-foreground"
        onDragEnd={finishWorkstreamReferenceDrag}
      >
        <div
          data-jones-gutter-toolbar=""
          className="flex shrink-0 items-center justify-between gap-2 pe-2 pt-1"
        >
          <ProfileGutterPicker slot={slot} profile={profile} profiles={profiles} />
          <PersonalStatusPill
            summary={roster.summary}
            statusFilter={filter}
            onStatusFilterChange={onFilterChange}
          />
        </div>
        {roster.unassigned.length > 0 ? (
          <section aria-label={gt`Unassigned`} className="py-1">
            <h3 className="px-2.5 py-1.5 text-xs font-medium text-sidebar-muted-foreground">
              {gt`Unassigned`}
            </h3>
            <GutterThreadList
              label={gt`Unassigned threads`}
              threads={roster.unassigned}
              renderRow={renderRow}
            />
          </section>
        ) : null}
        {roster.workstreams.map((entry) =>
          entry.workstream ? (
            <ProfileWorkstreamSection
              key={entry.workstream.id}
              roster={entry}
              workstream={entry.workstream}
              state={state}
              controller={controller}
              nameIconProjects={nameIconProjects}
              newThreadAction={newThreadAction(entry.workstream)}
              filter={filter}
              onFilterChange={onFilterChange}
              renderRow={renderRow}
            />
          ) : null,
        )}
        {roster.members.length === 0 && filter !== "all" ? (
          <p className="px-3 py-3 text-xs text-sidebar-muted-foreground">
            {gt`No threads match the current filters`}
          </p>
        ) : null}
      </div>
    </SidebarAppearanceProvider>
  );
}
