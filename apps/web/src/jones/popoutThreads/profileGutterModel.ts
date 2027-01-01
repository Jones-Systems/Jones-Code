import {
  threadProfileId,
  type SidebarProfilesState,
} from "@t3tools/client-runtime/jones/sidebarProfiles";
import {
  groupPersonalThreads,
  openPersonalWorkstreams,
  personalThreadKey,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { SidebarProfile } from "@t3tools/contracts/jones/sidebarProfiles";
import { isPersonalWorkstreamSnoozed } from "@t3tools/contracts/jones/workstreamsPersonal";

import {
  personalSidebarSummaryThreads,
  personalSidebarUnsettledThreads,
  summarizePersonalThreads,
  type PersonalThreadSummary,
} from "../workstreams/personalPresentation";
import type { PersonalStatusFilter } from "../workstreams/personalStatusFilter";
import {
  gutterThreadRows,
  workstreamGutterRosters,
  type WorkstreamGutterRoster,
} from "./workstreamGutterModel";

export interface ProfileGutterRoster {
  /** The profile, or `null` when it is deleted or not loaded. */
  readonly profile: SidebarProfile | null;
  /** Rows of the profile's threads that no open Workstream lists. */
  readonly unassigned: readonly EnvironmentThreadShell[];
  /** The profile's open, awake Workstreams. A status filter leaves out those with no match. */
  readonly workstreams: readonly WorkstreamGutterRoster[];
  /** Counts for the status pill, before any filter. */
  readonly summary: PersonalThreadSummary;
  /** Every row in the order the gutter lists them. */
  readonly members: readonly EnvironmentThreadShell[];
  /** The same threads before the filter; the first is the profile's top thread. */
  readonly eligible: readonly EnvironmentThreadShell[];
  /** Every unsettled thread of the profile, including those the gutter does not list. */
  readonly memberKeys: ReadonlySet<string>;
}

/** Reads one profile out of the thread roster, with the membership the main sidebar uses. */
export function buildProfileGutterRoster(input: {
  readonly state: PersonalWorkstreamsState;
  readonly profiles: SidebarProfilesState;
  readonly profileId: string;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly filter: PersonalStatusFilter;
  readonly nowMs: number;
}): ProfileGutterRoster {
  const { state, profiles, profileId, threads, filter, nowMs } = input;
  const owned = threads.filter((thread) => threadProfileId(profiles, state, thread) === profileId);
  const unsettled = personalSidebarUnsettledThreads(owned);
  const loose = gutterThreadRows(groupPersonalThreads(state, unsettled).ungrouped, filter, nowMs);
  const rosterOf = workstreamGutterRosters({ state, threads: owned, filter, nowMs });
  const groups = openPersonalWorkstreams(state)
    .filter(
      (workstream) =>
        profiles.profileIdByWorkstreamId.get(workstream.id) === profileId &&
        !isPersonalWorkstreamSnoozed(workstream, nowMs),
    )
    .map((workstream) => rosterOf(workstream.id));
  const eligible = [...loose.eligible, ...groups.flatMap((group) => group.eligible)];
  return {
    profile: profiles.profiles.find((profile) => profile.id === profileId) ?? null,
    unassigned: loose.members,
    workstreams: filter === "all" ? groups : groups.filter((group) => group.members.length > 0),
    summary: summarizePersonalThreads(
      personalSidebarSummaryThreads(eligible, new Date(nowMs).toISOString()),
      nowMs,
    ),
    members: [...loose.members, ...groups.flatMap((group) => group.members)],
    eligible,
    memberKeys: new Set(unsettled.map(personalThreadKey)),
  };
}
