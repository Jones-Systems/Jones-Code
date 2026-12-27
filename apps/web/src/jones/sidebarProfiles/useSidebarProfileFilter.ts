import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadWorkstreamId } from "@t3tools/client-runtime/jones/sidebarProfiles";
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
  type ProfileBarView,
} from "./filter";
import {
  readSidebarProfileNavigation,
  useListedSidebarProfileChoice,
  useSidebarProfiles,
} from "./state";

interface ProfileRoute {
  readonly owner: object;
  readonly key: string | null;
  readonly threadKey: string | null;
  readonly inPlace: boolean;
}

interface ProfileNavigation {
  readonly key: string;
  readonly choice: number;
  readonly inPlace: boolean;
}

// Share the sidebar layout's route lifetime across narrow and wide sidebar mounts.
const navigations = new WeakMap<object, ProfileNavigation>();

function profileNavigation(route: ProfileRoute, listedChoice: number) {
  const { choice, heldDisplay, selectedId } = readSidebarProfileNavigation();
  let navigation = route.key === null ? undefined : navigations.get(route.owner);
  if (route.key !== null && navigation?.key !== route.key) {
    navigation = { key: route.key, choice, inPlace: route.inPlace };
    navigations.set(route.owner, navigation);
  }
  return {
    choice,
    heldDisplay,
    // A new route can interrupt a prepared switch. An earlier route loses to the manual choice.
    canReveal:
      selectedId !== null &&
      navigation?.inPlace === false &&
      navigation.choice === choice &&
      (heldDisplay !== undefined || listedChoice === choice),
  };
}

/** Derives the sidebar's profile view without writing the saved choice. */
export function useSidebarProfileFilter(input: {
  readonly profileId: string | null;
  readonly route: ProfileRoute;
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
  const { roster, workstreams, visibleWorkstreams } = input;
  const profiles = useSidebarProfiles();
  const listedChoice = useListedSidebarProfileChoice();
  const { choice, heldDisplay, canReveal } = profileNavigation(input.route, listedChoice);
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
  const openRef =
    canReveal && input.route.threadKey !== null
      ? parseScopedThreadKey(input.route.threadKey)
      : null;
  const openThread =
    openRef === null
      ? undefined
      : input.currentRoster.find(
          ({ environmentId, id }) =>
            environmentId === openRef.environmentId && id === openRef.threadId,
        );
  // A shell can arrive ahead of its membership. Keep that row and its group visible until
  // the owning profile is known.
  const openKey = openThread === undefined ? null : personalThreadKey(openThread);
  const openProfileId = openKey === null ? null : (membership.get(openKey) ?? null);
  const retainedKey = openProfileId === null ? openKey : null;
  const retainedWorkstreamId =
    retainedKey !== null && openThread !== undefined
      ? threadWorkstreamId(workstreams, openThread)
      : null;
  const profileId =
    openProfileId ??
    (input.profileId === null || heldDisplay === null ? null : (heldDisplay ?? input.profileId));
  const profile = profiles.profiles.find(({ id }) => id === profileId) ?? null;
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
    split(rows, (thread) => {
      const key = personalThreadKey(thread);
      return key === retainedKey ? profileId : membership.get(key);
    });
  const workstreamOwner = ({ id }: { readonly id: string }) =>
    id === retainedWorkstreamId ? profileId : profiles.profileIdByWorkstreamId.get(id);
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
  const marksKey = JSON.stringify({
    marks,
    reveal: openProfileId === null ? null : { profileId: openProfileId, choice },
  } satisfies ProfileBarView);
  const threadsFor = splitThreads(roster);
  const snoozedFor = split(input.snoozedWorkstreams, workstreamOwner);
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
    profile,
    revealing: openProfileId !== null,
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
                workstreamOwner(item) === id ? [] : [item.id],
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
