import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  PersonalWorkstreamsState,
  PersonalWorkstreamView,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useEffect } from "react";
import { useShallow } from "zustand/react/shallow";
import { useComposerDraftStore, type DraftId } from "../../composerDraftStore";
import type { SidebarServers } from "../navigation/sidebarServerCapabilities";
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
  readProfileSelectionGeneration,
  revealSidebarProfile,
  useActiveSidebarProfile,
  useSidebarProfiles,
} from "./state";

interface ProfileRoute {
  readonly owner: object;
  readonly key: string | null;
  readonly threadKey: string | null;
  readonly inPlace: boolean;
}

interface ProfileReveal {
  readonly key: string;
  readonly selectionGeneration: number;
  readonly resolved: boolean;
}

// Share the sidebar layout's route lifetime across narrow and wide sidebar mounts.
const reveals = new WeakMap<object, ProfileReveal>();

function observeProfileRoute(route: ProfileRoute): ProfileReveal | undefined {
  if (route.key === null) return undefined;
  const previous = reveals.get(route.owner);
  if (previous?.key === route.key) return previous;
  const reveal = {
    key: route.key,
    selectionGeneration: readProfileSelectionGeneration(),
    resolved: route.inPlace,
  };
  reveals.set(route.owner, reveal);
  return reveal;
}

function resolveProfileReveal(owner: object, reveal: ProfileReveal): boolean {
  if (reveal.resolved || reveals.get(owner) !== reveal) return false;
  reveals.set(owner, { ...reveal, resolved: true });
  return true;
}

/** Limits the sidebar's roster to the selected profile. With All selected, nothing changes. */
export function useSidebarProfileFilter(input: {
  /** Threads the other sidebar filters allow, before any status filter. */
  readonly roster: readonly EnvironmentThreadShell[];
  /** The roster plus threads a snoozed Workstream hides, for the total count. */
  readonly currentRoster: readonly EnvironmentThreadShell[];
  readonly heldThreads: readonly EnvironmentThreadShell[];
  readonly route: ProfileRoute;
  readonly serverConfigs: SidebarServers;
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
  const routeOwner = input.route.owner;
  const reveal = observeProfileRoute(input.route);
  const revealThread =
    reveal === undefined || reveal.resolved || input.route.threadKey === null
      ? undefined
      : input.currentRoster.find(
          ({ environmentId, id }) =>
            scopedThreadKey(scopeThreadRef(environmentId, id)) === input.route.threadKey,
        );
  const capabilities =
    revealThread === undefined
      ? undefined
      : input.serverConfigs.get(revealThread.environmentId)?.environment.capabilities;
  // A cached roster can render before either subscription has reported this environment.
  const revealProfile =
    revealThread !== undefined &&
    capabilities !== undefined &&
    (capabilities.sidebarProfiles === undefined ||
      profiles.confirmedEnvironmentIds.has(revealThread.environmentId)) &&
    (capabilities.workstreamsPersonal?.version !== 1 ||
      workstreams.environments.some(
        (entry) => entry.environmentId === revealThread.environmentId && entry.confirmed,
      ))
      ? profileOf(revealThread)
      : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Persist the profile chosen for a newly opened thread after resolving its memberships.
  useEffect(() => {
    if (
      reveal === undefined ||
      revealProfile === undefined ||
      !resolveProfileReveal(routeOwner, reveal)
    )
      return;
    if (
      profileId !== null &&
      profileId !== revealProfile &&
      readActiveSidebarProfile()?.id === profileId
    )
      revealSidebarProfile(revealProfile, reveal.selectionGeneration);
  }, [routeOwner, reveal, profileId, revealProfile]);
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
