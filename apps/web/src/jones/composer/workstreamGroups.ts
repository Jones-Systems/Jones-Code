import type { PersonalWorkstreamView } from "@t3tools/client-runtime/jones/workstreams/personal";

const byName = (left: PersonalWorkstreamView, right: PersonalWorkstreamView) =>
  left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" }) ||
  left.id.localeCompare(right.id);

/**
 * The composer's Workstream choices by name: those in the profile first, then all others. Without
 * a profile, or when either part is empty, there is only one group.
 */
export function groupComposerWorkstreams(
  workstreams: readonly PersonalWorkstreamView[],
  profileIdByWorkstreamId: ReadonlyMap<string, string>,
  profileId: string | null,
): readonly (readonly PersonalWorkstreamView[])[] {
  const inProfile = ({ id }: PersonalWorkstreamView) =>
    profileId === null || profileIdByWorkstreamId.get(id) === profileId;
  return [workstreams.filter(inProfile), workstreams.filter((workstream) => !inProfile(workstream))]
    .filter((group) => group.length > 0)
    .map((group) => group.toSorted(byName));
}
