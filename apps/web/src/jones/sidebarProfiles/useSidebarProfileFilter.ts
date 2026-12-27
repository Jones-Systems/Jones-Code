import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadWorkstreamId } from "@t3tools/client-runtime/jones/sidebarProfiles";
import type {
  PersonalWorkstreamsState,
  PersonalWorkstreamView,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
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
  type ProfileBarView,
} from "./filter";
import { useActiveSidebarProfile, useSidebarProfileChoice, useSidebarProfiles } from "./state";

interface ProfileRoute {
  readonly owner: object;
  readonly key: string | null;
  readonly threadKey: string | null;
  readonly inPlace: boolean;
}

interface ProfileNavigation {
  readonly key: string;
  readonly selectionGeneration: number;
  readonly inPlace: boolean;
}

// Share the sidebar layout's route lifetime across narrow and wide sidebar mounts.
const navigations = new WeakMap<object, ProfileNavigation>();

function mayRevealProfile(route: ProfileRoute, selectionGeneration: number): boolean {
  if (route.key === null) return false;
  let navigation = navigations.get(route.owner);
  if (navigation?.key !== route.key) {
    navigation = { key: route.key, selectionGeneration, inPlace: route.inPlace };
    navigations.set(route.owner, navigation);
  }
  return !navigation.inPlace && navigation.selectionGeneration === selectionGeneration;
}

/** Derives the sidebar's profile view without writing the saved choice. */
export function useSidebarProfileFilter(input: {
  /** Threads the other sidebar filters allow, before any status filter. */
  readonly roster: readonly EnvironmentThreadShell[];
  /** The roster plus threads a snoozed Workstream hides, for the total count. */
  readonly currentRoster: readonly EnvironmentThreadShell[];
  readonly heldThreads: readonly EnvironmentThreadShell[];
  readonly route: ProfileRoute;
  readonly threadListVisible: boolean;
  readonly excludedEnvironmentIds: ReadonlySet<string>;
  readonly workstreams: PersonalWorkstreamsState;
  readonly visibleWorkstreams: PersonalWorkstreamsState;
  readonly snoozedWorkstreams: readonly PersonalWorkstreamView[];
  readonly now: string;
}) {
  const { roster, workstreams, visibleWorkstreams } = input;
  const profiles = useSidebarProfiles();
  const selectedProfile = useActiveSidebarProfile();
  const choice = useSidebarProfileChoice();
  const canReveal = mayRevealProfile(input.route, choice.sequence);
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
  const openRef =
    selectedProfile !== null && canReveal && input.route.threadKey !== null
      ? parseScopedThreadKey(input.route.threadKey)
      : null;
  const openThread =
    openRef === null
      ? undefined
      : input.currentRoster.find(
          ({ environmentId, id }) =>
            environmentId === openRef.environmentId && id === openRef.threadId,
        );
  // A shell can arrive ahead of its membership even on an established connection.
  // Use the last known membership and keep the open row visible while it is unknown.
  const openProfileId = openThread === undefined ? null : profileOf(openThread);
  const profile = profiles.profiles.find(({ id }) => id === openProfileId) ?? selectedProfile;
  const profileId = profile?.id ?? null;
  const markRoster = hasProfiles ? roster : NO_THREADS;
  const input_ = useThreadStatusSelection(markRoster, "input", "current", input.now);
  const done = useThreadStatusSelection(markRoster, "done", "current", input.now);
  // A string keeps the memoized footer stable across thread events that leave this view unchanged.
  const marksKey = JSON.stringify({
    profileId,
    marks: profileMarks(profileOf, input_.threads, done.threads),
    choice,
    threadListVisible: input.threadListVisible,
  } satisfies ProfileBarView);

  if (profileId === null)
    return {
      profile,
      marksKey,
      threads: roster,
      currentThreadCount: countCurrentThreads(input.currentRoster),
      visibleWorkstreams,
      snoozedWorkstreams: input.snoozedWorkstreams,
      hiddenWorkstreamIds: NO_IDS,
      unheldCount: null,
    };
  const openWorkstreamId =
    openThread !== undefined && openProfileId === null
      ? threadWorkstreamId(workstreams, openThread)
      : null;
  const showWorkstream = ({ id }: { readonly id: string }) =>
    id === openWorkstreamId || profiles.profileIdByWorkstreamId.get(id) === profileId;
  const showThread = (thread: EnvironmentThreadShell) =>
    thread === openThread || profileOf(thread) === profileId;
  return {
    profile,
    marksKey,
    threads: roster.filter(showThread),
    currentThreadCount: countCurrentThreads(input.currentRoster.filter(showThread)),
    visibleWorkstreams: {
      ...visibleWorkstreams,
      workstreams: visibleWorkstreams.workstreams.filter(showWorkstream),
    },
    snoozedWorkstreams: input.snoozedWorkstreams.filter(showWorkstream),
    hiddenWorkstreamIds: new Set(
      workstreams.workstreams.flatMap((workstream) =>
        showWorkstream(workstream) ? [] : [workstream.id],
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

export function useDraftIdsInProfile(
  draftIds: readonly DraftId[],
  profileId: string | null,
): readonly DraftId[] {
  const profiles = useSidebarProfiles();
  return useComposerDraftStore(
    useShallow((store) =>
      draftIdsInProfile(profiles, profileId, store.draftThreadsByThreadKey, draftIds),
    ),
  );
}
