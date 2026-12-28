import type { SidebarProfilesState } from "@t3tools/client-runtime/jones/sidebarProfiles";
import type { PersonalWorkstreamView } from "@t3tools/client-runtime/jones/workstreams/personal";

const byName = (left: PersonalWorkstreamView, right: PersonalWorkstreamView) =>
  left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" }) ||
  left.id.localeCompare(right.id);

export function groupComposerWorkstreams(
  workstreams: readonly PersonalWorkstreamView[],
  { profiles, profileIdByWorkstreamId }: SidebarProfilesState,
) {
  const sorted = workstreams.toSorted(byName);
  const byProfile = new Map(profiles.map(({ id }) => [id, [] as PersonalWorkstreamView[]]));
  const names = new Map(profiles.map(({ id, name }) => [id, name]));
  const last = profiles.at(-1);
  const fallback = last && byProfile.get(last.id);

  // Older profile snapshots leave these Workstreams in All. Keep them reachable here.
  for (const workstream of sorted) {
    const membership = profileIdByWorkstreamId.get(workstream.id);
    ((membership === undefined ? undefined : byProfile.get(membership)) ?? fallback)?.push(
      workstream,
    );
  }

  return { sorted, byProfile, names };
}
