import type { SidebarProfilesState } from "@t3tools/client-runtime/jones/sidebarProfiles";
import { personalThreadKey } from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { SidebarProfile } from "@t3tools/contracts/jones/sidebarProfiles";
import * as Schema from "effect/Schema";
import { useEffectEvent, useLayoutEffect, useState } from "react";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { profileMarks, type ProfileMark } from "./filter";
import { profileColors } from "./presentation";

const COLLAPSED_PROFILE_GROUPS = "jones:sidebar:collapsed-profile-groups";
const ProfileIds = Schema.Array(Schema.String);
const OPEN_BY_DEFAULT: readonly string[] = [];

export interface WorkstreamProfileGroup {
  readonly profile: SidebarProfile;
  readonly color: string;
  readonly mark: ProfileMark | undefined;
  readonly workstreamIds: readonly string[];
  readonly expanded: boolean;
}

export interface AllWorkstreamProfiles {
  readonly groups: readonly WorkstreamProfileGroup[];
  readonly toggle: (profileId: string) => void;
  readonly reveal: (workstreamId: string) => void;
}

export function useAllWorkstreamProfiles({
  profiles,
  attentionThreads,
  filterKey,
  routeKey,
  routedWorkstreamId,
  revealRoutes,
}: {
  readonly profiles: SidebarProfilesState;
  readonly attentionThreads: Readonly<Record<"input" | "done", readonly EnvironmentThreadShell[]>>;
  readonly filterKey: string | null;
  readonly routeKey: string | null;
  readonly routedWorkstreamId: string | undefined;
  readonly revealRoutes: boolean;
}) {
  const [collapsed, setCollapsed] = useLocalStorage(
    COLLAPSED_PROFILE_GROUPS,
    OPEN_BY_DEFAULT,
    ProfileIds,
  );
  const { profileIdByWorkstreamId } = profiles;
  const routedProfileId =
    routedWorkstreamId === undefined ? undefined : profileIdByWorkstreamId.get(routedWorkstreamId);
  const filteredRoute =
    filterKey !== null && revealRoutes && routeKey !== null && routedProfileId !== undefined
      ? JSON.stringify([routeKey, routedProfileId])
      : null;
  // A filter starts with its matches expanded. Disclosures within that result list
  // last for the current filter, so clearing it restores the owner's ordinary layout.
  const [filtered, setFiltered] = useState({
    key: filterKey,
    route: filteredRoute,
    collapsed: OPEN_BY_DEFAULT,
  });
  if (filtered.key !== filterKey || filtered.route !== filteredRoute) {
    setFiltered({
      key: filterKey,
      route: filteredRoute,
      collapsed:
        filtered.key !== filterKey
          ? OPEN_BY_DEFAULT
          : filtered.collapsed.filter((id) => filteredRoute === null || id !== routedProfileId),
    });
  }
  const closed = filterKey === null ? collapsed : filtered.collapsed;
  const toggle = (id: string) => {
    const update = (ids: readonly string[]) =>
      ids.includes(id) ? ids.filter((entry) => entry !== id) : [...ids, id];
    if (filterKey === null) setCollapsed(update);
    else setFiltered((current) => ({ ...current, collapsed: update(current.collapsed) }));
  };
  const openStoredProfile = (id: string) => {
    if (collapsed.includes(id)) setCollapsed((ids) => ids.filter((entry) => entry !== id));
  };
  const revealProfile = (id: string | undefined) => {
    if (id === undefined) return;
    openStoredProfile(id);
    if (filtered.collapsed.includes(id))
      setFiltered((current) => ({
        ...current,
        collapsed: current.collapsed.filter((entry) => entry !== id),
      }));
  };
  const revealRouteProfile = useEffectEvent((id: string | undefined) => {
    if (revealRoutes && id !== undefined) openStoredProfile(id);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Navigation opens the destination profile before the active row's scroll reveal.
  useLayoutEffect(() => {
    if (routeKey !== null) revealRouteProfile(routedProfileId);
  }, [routeKey, routedProfileId]);

  return (
    workstreams: readonly {
      readonly workstream: { readonly id: string };
      readonly threads: readonly EnvironmentThreadShell[];
    }[],
  ): AllWorkstreamProfiles | undefined => {
    if (profiles.profiles.length === 0) return undefined;
    const byProfile = new Map<string, string[]>();
    const closedProfileByThread = new Map<string, string>();
    for (const { workstream, threads } of workstreams) {
      const id = profileIdByWorkstreamId.get(workstream.id);
      if (id === undefined || (filterKey !== null && threads.length === 0)) continue;
      const ids = byProfile.get(id);
      if (ids === undefined) byProfile.set(id, [workstream.id]);
      else ids.push(workstream.id);
      // Only rows inside a displayed Workstream contribute to a closed heading.
      if (closed.includes(id)) {
        for (const thread of threads) closedProfileByThread.set(personalThreadKey(thread), id);
      }
    }
    const marks =
      closedProfileByThread.size === 0
        ? {}
        : profileMarks(
            (thread) => closedProfileByThread.get(personalThreadKey(thread)) ?? null,
            attentionThreads.input,
            attentionThreads.done,
          );
    const colors = profileColors(profiles.profiles);
    return {
      groups: profiles.profiles.flatMap((profile) => {
        const workstreamIds = byProfile.get(profile.id) ?? [];
        if (filterKey !== null && workstreamIds.length === 0) return [];
        return [
          {
            profile,
            color: colors.get(profile.id)!,
            mark: marks[profile.id],
            workstreamIds,
            expanded: !closed.includes(profile.id),
          },
        ];
      }),
      toggle,
      reveal: (id) => revealProfile(profileIdByWorkstreamId.get(id)),
    };
  };
}
