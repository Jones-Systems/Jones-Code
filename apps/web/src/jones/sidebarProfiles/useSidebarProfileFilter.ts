import type {
  PersonalWorkstreamsState,
  PersonalWorkstreamView,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { personalThreadKey } from "@t3tools/client-runtime/jones/workstreams/personal";
import { useShallow } from "zustand/react/shallow";
import { useComposerDraftStore, type DraftId } from "../../composerDraftStore";
import { countCurrentThreads } from "../threadStatusFilter/model";

import {
  draftProfileId,
  draftThreadProfiles,
  listedThreadProfileId,
  profileMarks,
  unheldProfileThreadCounts,
} from "./filter";
import { useSidebarProfiles } from "./state";

/** Limits the sidebar's roster to the selected profile. With All selected, nothing changes. */
export function useSidebarProfileFilter(input: {
  readonly profileId: string | null;
  /** Threads the other sidebar filters allow, before any status filter. */
  readonly roster: readonly EnvironmentThreadShell[];
  /** The roster plus threads a snoozed Workstream hides, for the total count. */
  readonly currentRoster: readonly EnvironmentThreadShell[];
  readonly heldThreads: readonly EnvironmentThreadShell[];
  readonly excludedEnvironmentIds: ReadonlySet<string>;
  readonly workstreams: PersonalWorkstreamsState;
  readonly visibleWorkstreams: PersonalWorkstreamsState;
  readonly snoozedWorkstreams: readonly PersonalWorkstreamView[];
  readonly classified: Readonly<
    Record<"working" | "input" | "done", readonly EnvironmentThreadShell[]>
  >;
}) {
  const { roster, workstreams, visibleWorkstreams, profileId } = input;
  const profiles = useSidebarProfiles();
  const hasProfiles = profiles.profiles.length > 0;
  const draftProfiles = useComposerDraftStore(
    useShallow((store) =>
      hasProfiles
        ? draftThreadProfiles(profiles, store.draftThreadsByThreadKey)
        : NO_DRAFT_PROFILES,
    ),
  );
  const profileOf = (thread: EnvironmentThreadShell) =>
    listedThreadProfileId(profiles, workstreams, draftProfiles, thread);
  // Membership is shared by status, section, count and list projections. A drop may
  // replace a shell, so key by machine and thread, not by object reference.
  const membership = new Map<string, string | null>();
  if (hasProfiles) {
    for (const thread of input.currentRoster)
      membership.set(personalThreadKey(thread), profileOf(thread));
  }
  const split = <T>(items: readonly T[], owner: (item: T) => string | null | undefined) => {
    const byProfile = new Map<string, T[]>();
    if (hasProfiles) {
      for (const item of items) {
        const id = owner(item);
        if (id == null) continue;
        const bucket = byProfile.get(id);
        if (bucket) bucket.push(item);
        else byProfile.set(id, [item]);
      }
    }
    return (id: string | null): readonly T[] => (id === null ? items : (byProfile.get(id) ?? []));
  };
  const splitThreads = (rows: readonly EnvironmentThreadShell[]) =>
    split(rows, (thread) => membership.get(personalThreadKey(thread)));
  // Classify once in the shared status filter, including its activity window
  // and wake clock. A retained route row never contributes a status mark.
  const ownerOf = (thread: EnvironmentThreadShell) =>
    membership.get(personalThreadKey(thread)) ?? null;
  const marks = hasProfiles
    ? profileMarks(ownerOf, input.classified.input, input.classified.done)
    : {};
  const saved = marks[profileId ?? ""];
  const counts = {
    input: saved?.input ?? 0,
    done: saved?.done ?? 0,
    working:
      profileId === null
        ? 0
        : input.classified.working.filter((thread) => ownerOf(thread) === profileId).length,
  };
  const marksKey = JSON.stringify(marks);
  const threadsFor = splitThreads(roster);
  const snoozedFor = split(input.snoozedWorkstreams, (item) =>
    profiles.profileIdByWorkstreamId.get(item.id),
  );
  const unheld = hasProfiles
    ? unheldProfileThreadCounts({
        profiles,
        workstreams,
        heldThreads: input.heldThreads,
        excludedEnvironmentIds: input.excludedEnvironmentIds,
      })
    : new Map<string, number>();
  return {
    profileId,
    marks,
    marksKey,
    splitThreads,
    counts,
    currentThreadCount: countCurrentThreads(splitThreads(input.currentRoster)(profileId)),
    visibleWorkstreams,
    forProfile: (id: string | null) => ({
      workstreamRosterThreads: threadsFor(id),
      snoozedWorkstreams: snoozedFor(id),
      hiddenWorkstreamIds:
        id === null
          ? NO_IDS
          : new Set(
              workstreams.workstreams.flatMap((item) =>
                profiles.profileIdByWorkstreamId.get(item.id) === id ? [] : [item.id],
              ),
            ),
      unheldCount: id === null ? null : (unheld.get(id) ?? 0),
    }),
  };
}

const NO_IDS: ReadonlySet<string> = new Set();
const NO_DRAFT_PROFILES: Readonly<Record<string, string>> = {};

export function useProfileDraftIds(draftIds: readonly DraftId[]) {
  const profiles = useSidebarProfiles();
  const owners = useComposerDraftStore(
    useShallow((store) =>
      draftIds.map((id) => {
        const draft = store.draftThreadsByThreadKey[id];
        return draft ? draftProfileId(profiles, draft) : null;
      }),
    ),
  );
  return (id: string | null) =>
    id === null ? draftIds : draftIds.filter((_, index) => owners[index] === id);
}
