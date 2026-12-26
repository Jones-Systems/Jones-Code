import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  PersonalWorkstreamsState,
  PersonalWorkstreamView,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useEffect, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { useComposerDraftStore, type DraftId } from "../../composerDraftStore";
import { countCurrentThreads } from "../threadStatusFilter/model";
import { useThreadStatusSelection } from "../threadStatusFilter/useThreadStatusFilter";
import {
  draftIdsInProfile,
  draftThreadProfiles,
  listedThreadProfileId,
  profileMarks,
  unheldProfileThreadCount,
} from "./filter";
import {
  readActiveSidebarProfile,
  selectSidebarProfile,
  useActiveSidebarProfile,
  useSidebarProfiles,
} from "./state";

/** Limits the sidebar's roster to the selected profile. With All selected, nothing changes. */
export function useSidebarProfileFilter(input: {
  /** Threads the other sidebar filters allow, before any status filter. */
  readonly roster: readonly EnvironmentThreadShell[];
  /** The roster plus threads a snoozed Workstream hides, for the total count. */
  readonly currentRoster: readonly EnvironmentThreadShell[];
  readonly heldThreads: readonly EnvironmentThreadShell[];
  readonly revealThreadKey: string | null;
  readonly excludedEnvironmentIds: ReadonlySet<string>;
  readonly workstreams: PersonalWorkstreamsState;
  readonly visibleWorkstreams: PersonalWorkstreamsState;
  readonly snoozedWorkstreams: readonly PersonalWorkstreamView[];
  readonly now: string;
}) {
  const { roster, workstreams, visibleWorkstreams } = input;
  const profiles = useSidebarProfiles();
  const profileId = useActiveSidebarProfile()?.id ?? null;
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
  const revealThread =
    input.revealThreadKey === null
      ? undefined
      : input.currentRoster.find(
          ({ environmentId, id }) =>
            scopedThreadKey(scopeThreadRef(environmentId, id)) === input.revealThreadKey,
        );
  const revealProfile = revealThread === undefined ? undefined : profileOf(revealThread);
  const checkedReveal = useRef<string | null>(null);
  // History, links and the palette all open a route. Spend its reveal once so a manual
  // profile switch while that thread stays open remains in force.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Persist the profile chosen for a newly opened thread after resolving its memberships.
  useEffect(() => {
    if (input.revealThreadKey === null) {
      checkedReveal.current = null;
      return;
    }
    if (revealProfile === undefined || checkedReveal.current === input.revealThreadKey) return;
    checkedReveal.current = input.revealThreadKey;
    if (
      profileId !== null &&
      profileId !== revealProfile &&
      readActiveSidebarProfile()?.id === profileId
    )
      selectSidebarProfile(revealProfile);
  }, [input.revealThreadKey, profileId, revealProfile]);
  const markRoster = hasProfiles ? roster : NO_THREADS;
  const input_ = useThreadStatusSelection(markRoster, "input", "current", input.now);
  const done = useThreadStatusSelection(markRoster, "done", "current", input.now);
  // A string, so the footer only renders again when a mark changes and not on every thread event.
  const marksKey = hasProfiles
    ? JSON.stringify(profileMarks(profileOf, input_.threads, done.threads))
    : "{}";

  if (profileId === null)
    return {
      profileId,
      marksKey,
      threads: roster,
      currentThreadCount: countCurrentThreads(input.currentRoster),
      visibleWorkstreams,
      snoozedWorkstreams: input.snoozedWorkstreams,
      hiddenWorkstreamIds: NO_IDS,
      unheldCount: null,
    };
  const inProfile = (workstream: { readonly id: string }) =>
    profiles.profileIdByWorkstreamId.get(workstream.id) === profileId;
  return {
    profileId,
    marksKey,
    threads: roster.filter((thread) => profileOf(thread) === profileId),
    currentThreadCount: countCurrentThreads(
      input.currentRoster.filter((thread) => profileOf(thread) === profileId),
    ),
    visibleWorkstreams: {
      ...visibleWorkstreams,
      workstreams: visibleWorkstreams.workstreams.filter(inProfile),
    },
    snoozedWorkstreams: input.snoozedWorkstreams.filter(inProfile),
    hiddenWorkstreamIds: new Set(
      workstreams.workstreams.flatMap((workstream) =>
        inProfile(workstream) ? [] : [workstream.id],
      ),
    ),
    /** Null means the server's own count applies. */
    unheldCount: unheldProfileThreadCount({
      profiles,
      workstreams,
      profileId,
      heldThreads: input.heldThreads,
      excludedEnvironmentIds: input.excludedEnvironmentIds,
    }),
  };
}

const NO_THREADS: readonly EnvironmentThreadShell[] = [];
const NO_IDS: ReadonlySet<string> = new Set();
const NO_DRAFT_PROFILES: Readonly<Record<string, string>> = {};

export function useDraftIdsInActiveProfile(draftIds: readonly DraftId[]): readonly DraftId[] {
  const profiles = useSidebarProfiles();
  const profileId = useActiveSidebarProfile()?.id ?? null;
  return useComposerDraftStore(
    useShallow((store) =>
      draftIdsInProfile(profiles, profileId, store.draftThreadsByThreadKey, draftIds),
    ),
  );
}
