import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";

import { usePersonalWorkstreams } from "../../state/workstreamsPersonal";
import { useSidebarProfiles } from "../sidebarProfiles/state";
import { GutterWorkspacePane } from "./GutterWorkspacePane";
import { usePopoutSlotStore } from "./popoutSlotStore";
import type { PopoutSlotName, ProfilePopoutSlot } from "./popoutSlots";
import { buildProfileGutterRoster } from "./profileGutterModel";
import { ProfileGutterSidebar } from "./ProfileGutterSidebar";
import { useGutterThreads } from "./useGutterThreads";
import { useWorkstreamGutterFilter } from "./workstreamGutterFilter";

/**
 * One sidebar profile's workspace in a Focus Mode gutter. It keeps its own profile: switching the
 * main sidebar's profile leaves it alone, and nothing here switches the sidebar.
 */
export function ProfileGutterPane({
  slot,
  entry,
  mainThreadRef,
}: {
  readonly slot: PopoutSlotName;
  readonly entry: ProfilePopoutSlot;
  readonly mainThreadRef: ScopedThreadRef | null;
}) {
  const { profileId } = entry;
  const gt = useGT();
  const selectThread = usePopoutSlotStore((state) => state.selectProfileThread);
  const setSidebarOpen = usePopoutSlotStore((state) => state.setProfileSidebarOpen);
  const { state } = usePersonalWorkstreams();
  const profiles = useSidebarProfiles();
  const { shells, threads, nowMs } = useGutterThreads();
  const { filter, setFilter } = useWorkstreamGutterFilter(slot, `profile:${profileId}`);
  const roster = buildProfileGutterRoster({ state, profiles, profileId, threads, filter, nowMs });
  const { profile } = roster;
  return (
    <GutterWorkspacePane
      slot={slot}
      entry={entry}
      workspaceId={profileId}
      name={profile?.name ?? null}
      listKnown={profiles.profiles.length > 0 || profiles.canEdit}
      roster={roster}
      shells={shells}
      mainThreadRef={mainThreadRef}
      labels={{
        sidebar: gt`Profile sidebar`,
        showSidebar: gt`Show profile sidebar`,
        hideSidebar: gt`Hide profile sidebar`,
        closeSidebar: gt`Close profile sidebar`,
        loading: gt`Loading the profile…`,
        missing: gt`Profile not found`,
        missingDescription: gt`This profile was deleted.`,
        emptyDescription: gt`This profile has no active threads right now.`,
        dropHint: gt`Drag a profile here to switch it`,
      }}
      onSelectThread={(threadRef) => selectThread(slot, profileId, threadRef)}
      onSidebarOpenChange={(open) => setSidebarOpen(slot, profileId, open)}
      renderSidebar={(activeThreadRef, onSelect) =>
        profile ? (
          <ProfileGutterSidebar
            slot={slot}
            profile={profile}
            profiles={profiles.profiles}
            roster={roster}
            filter={filter}
            onFilterChange={setFilter}
            activeThreadRef={activeThreadRef}
            onSelect={onSelect}
          />
        ) : null
      }
    />
  );
}
