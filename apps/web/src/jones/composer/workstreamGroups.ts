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

  for (const workstream of sorted) {
    const profileId = profileIdByWorkstreamId.get(workstream.id);
    if (profileId !== undefined) byProfile.get(profileId)?.push(workstream);
  }

  return { sorted, byProfile, names };
}
