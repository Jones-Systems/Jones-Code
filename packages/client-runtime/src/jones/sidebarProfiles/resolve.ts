import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SidebarProfile } from "@t3tools/contracts/jones/sidebarProfiles";
import type { PersonalThreadRef, PersonalWorkstreamsState } from "../workstreams/personal/types.ts";
import { personalThreadKey } from "../workstreams/personal/controller.ts";

export interface SidebarProfilesState {
  /** Some environment can store profiles. */
  readonly supported: boolean;
  /** A connected environment accepts profile changes now. */
  readonly canEdit: boolean;
  /** Environments whose current connection has delivered a profile snapshot. */
  readonly confirmedEnvironmentIds: ReadonlySet<EnvironmentId>;
  /** Live profiles, left to right. */
  readonly profiles: readonly SidebarProfile[];
  /** Only memberships in live profiles. */
  readonly profileIdByWorkstreamId: ReadonlyMap<string, string>;
  readonly profileIdByThreadKey: ReadonlyMap<string, string>;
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
