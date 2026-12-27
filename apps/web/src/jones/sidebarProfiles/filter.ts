import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  threadProfileId,
  type SidebarProfilesState,
} from "@t3tools/client-runtime/jones/sidebarProfiles";
import {
  personalThreadKey,
  type PersonalThreadRef,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DraftId, DraftSessionState } from "../../composerDraftStore";
import type { SidebarProfileChoice } from "./state";

type Assignments = Pick<PersonalWorkstreamsState, "assignmentsByThreadKey">;

/** The profile a draft's thread will be in once it is sent. */
export function draftProfileId(
  profiles: SidebarProfilesState,
  draft: Pick<DraftSessionState, "newThreadProfileId" | "newThreadWorkstreamId">,
): string | null {
  if (draft.newThreadWorkstreamId)
    return profiles.profileIdByWorkstreamId.get(draft.newThreadWorkstreamId) ?? null;
  return profiles.profiles.some((profile) => profile.id === draft.newThreadProfileId)
    ? (draft.newThreadProfileId ?? null)
    : null;
}

/** Profile of each thread that a draft is still turning into, by scoped thread key. */
export function draftThreadProfiles(
  profiles: SidebarProfilesState,
  drafts: Readonly<Record<string, DraftSessionState>>,
): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const draft of Object.values(drafts)) {
    const profileId = draftProfileId(profiles, draft);
    if (profileId !== null)
      result[scopedThreadKey(scopeThreadRef(draft.environmentId, draft.threadId))] = profileId;
  }
  return result;
}

export function draftIdsInProfile(
  profiles: SidebarProfilesState,
  profileId: string | null,
  drafts: Readonly<Record<string, DraftSessionState>>,
  draftIds: readonly DraftId[],
): readonly DraftId[] {
  if (profileId === null) return draftIds;
  return draftIds.filter((id) => {
    const draft = drafts[id];
    return draft !== undefined && draftProfileId(profiles, draft) === profileId;
  });
}

/** Resolves a listed thread, using its draft until the thread's own record arrives. */
export function listedThreadProfileId(
  profiles: SidebarProfilesState,
  workstreams: Assignments,
  draftProfiles: Readonly<Record<string, string>>,
  thread: PersonalThreadRef,
): string | null {
  return (
    threadProfileId(profiles, workstreams, thread) ??
    (workstreams.assignmentsByThreadKey.get(personalThreadKey(thread))?.workstreamId == null
      ? (draftProfiles[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))] ?? null)
      : null)
  );
}

/**
 * How many of a profile's threads this client does not hold. The server counts older settled
 * threads by project only, so this bounds that count for one profile.
 */
export function unheldProfileThreadCount(input: {
  readonly profiles: SidebarProfilesState;
  readonly workstreams: Assignments;
  readonly profileId: string;
  readonly heldThreads: readonly EnvironmentThreadShell[];
  readonly excludedEnvironmentIds: ReadonlySet<string>;
}): number {
  const { profiles, workstreams, profileId } = input;
  const members = new Set<string>();
  for (const [key, id] of profiles.profileIdByThreadKey)
    if (id === profileId && workstreams.assignmentsByThreadKey.get(key)?.workstreamId == null)
      members.add(key);
  for (const [key, { workstreamId }] of workstreams.assignmentsByThreadKey)
    if (workstreamId && profiles.profileIdByWorkstreamId.get(workstreamId) === profileId)
      members.add(key);
  for (const thread of input.heldThreads) members.delete(personalThreadKey(thread));
  let count = 0;
  for (const key of members) {
    const [environmentId] = JSON.parse(key) as [EnvironmentId, string];
    if (!input.excludedEnvironmentIds.has(environmentId)) count++;
  }
  return count;
}

export interface ProfileMark {
  readonly input: number;
  readonly done: number;
}
/** Marks by profile ID; the empty string is for threads in no profile. */
export type ProfileMarks = Readonly<Record<string, ProfileMark>>;

export interface ProfileBarView {
  readonly profileId: string | null;
  readonly marks: ProfileMarks;
  readonly choice: SidebarProfileChoice;
  readonly threadListVisible: boolean;
}

export function profileMarks(
  profileOf: (thread: EnvironmentThreadShell) => string | null,
  input: readonly EnvironmentThreadShell[],
  done: readonly EnvironmentThreadShell[],
): ProfileMarks {
  const marks: Record<string, { input: number; done: number }> = {};
  for (const [kind, threads] of [
    ["input", input],
    ["done", done],
  ] as const)
    for (const thread of threads) {
      const mark = (marks[profileOf(thread) ?? ""] ??= { input: 0, done: 0 });
      mark[kind]++;
    }
  return marks;
}
