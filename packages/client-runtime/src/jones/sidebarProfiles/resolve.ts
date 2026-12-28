import type { SidebarProfile } from "@t3tools/contracts/jones/sidebarProfiles";
import type { PersonalThreadRef, PersonalWorkstreamsState } from "../workstreams/personal/types.ts";
import { personalThreadKey } from "../workstreams/personal/controller.ts";

export interface SidebarProfilesState {
  /** Some environment can store profiles. */
  readonly supported: boolean;
  /** A connected environment accepts profile changes now. */
  readonly canEdit: boolean;
  /** A connected writable environment can store icon choices. */
  readonly canEditIcons: boolean;
  /** Live profiles, left to right. */
  readonly profiles: readonly SidebarProfile[];
  /** Live memberships, including the display fallback for Workstreams without one. */
  readonly profileIdByWorkstreamId: ReadonlyMap<string, string>;
  readonly profileIdByThreadKey: ReadonlyMap<string, string>;
}

/** The first live Other in display order, or the last live profile. */
export function workstreamFallbackProfileId(profiles: readonly SidebarProfile[]): string | null {
  return (
    profiles.find((profile) => profile.name.trim().toLowerCase() === "other")?.id ??
    profiles.at(-1)?.id ??
    null
  );
}

/** Adds display ownership without changing any membership that can be synced or saved. */
export function resolveWorkstreamProfiles(
  state: SidebarProfilesState,
  workstreams: readonly { readonly id: string }[],
): SidebarProfilesState {
  const fallback = workstreamFallbackProfileId(state.profiles);
  if (fallback === null) return state;
  const profileIdByWorkstreamId = new Map(state.profileIdByWorkstreamId);
  for (const { id } of workstreams) {
    if (!profileIdByWorkstreamId.has(id)) profileIdByWorkstreamId.set(id, fallback);
  }
  return { ...state, profileIdByWorkstreamId };
}

/** The Workstream holding a thread, including a closed one whose group is not listed. */
export const threadWorkstreamId = (
  workstreams: Pick<PersonalWorkstreamsState, "assignmentsByThreadKey">,
  thread: PersonalThreadRef,
): string | null =>
  workstreams.assignmentsByThreadKey.get(personalThreadKey(thread))?.workstreamId ?? null;

/** The profile a thread is shown in. Its Workstream decides; its own membership is the fallback. */
export function threadProfileId(
  profiles: Pick<SidebarProfilesState, "profileIdByThreadKey" | "profileIdByWorkstreamId">,
  workstreams: Pick<PersonalWorkstreamsState, "assignmentsByThreadKey">,
  thread: PersonalThreadRef,
): string | null {
  const workstreamId = threadWorkstreamId(workstreams, thread);
  return (
    (workstreamId === null
      ? profiles.profileIdByThreadKey.get(personalThreadKey(thread))
      : profiles.profileIdByWorkstreamId.get(workstreamId)) ?? null
  );
}
