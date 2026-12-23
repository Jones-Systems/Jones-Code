import { threadWorkstreamId } from "@t3tools/client-runtime/jones/sidebarProfiles";
import {
  personalThreadKey,
  type PersonalThreadRef,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { ContextMenuItem } from "@t3tools/contracts";
import { msg } from "gt-react";
import { toastManager } from "../../components/ui/toast";
import { stackedThreadToast } from "../../components/ui/toastHelpers";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { personalWorkstreamsController } from "../../state/workstreamsPersonal";
import { showProfileFailure } from "./notices";
import { readSidebarProfiles, sidebarProfilesController } from "./state";

export type ProfileMenuId = "move-to-profile" | `profile:${string}`;
const NO_PROFILE = "profile:none";
const PROFILE_PREFIX = "profile:id:";

export async function putThreadsInProfile(
  threads: readonly PersonalThreadRef[],
  profileId: string | null,
): Promise<void> {
  const result = await sidebarProfilesController.assignThreads(threads, profileId);
  if (!result.ok) {
    showProfileFailure(
      threads.length === 1
        ? m(msg("The thread was not moved"))
        : m(msg("Some threads were not moved")),
      result.reason,
    );
    return;
  }
  const name = readSidebarProfiles().profiles.find((profile) => profile.id === profileId)?.name;
  toastManager.add(
    stackedThreadToast({
      type: "success",
      title: name === undefined ? m(msg("Removed from profile")) : m(msg`Moved to ${{ name }}`),
      timeout: 1_500,
    }),
  );
}

/**
 * "Move to profile" for one or more threads. A thread in a Workstream follows the Workstream, so
 * only the others can be moved on their own.
 */
export function threadProfileMenu(
  threads: readonly PersonalThreadRef[],
  canOperate: () => boolean,
): {
  readonly items: ReadonlyArray<ContextMenuItem<ProfileMenuId>>;
  readonly onAction: (action: string) => boolean;
} {
  const profiles = readSidebarProfiles();
  const workstreams = appAtomRegistry.get(personalWorkstreamsController.state);
  if (profiles.profiles.length === 0) return { items: [], onAction: () => false };
  const movable = threads.filter((thread) => threadWorkstreamId(workstreams, thread) === null);
  const [first] = threads;
  const workstreamId = first ? threadWorkstreamId(workstreams, first) : null;
  const workstreamName = workstreams.workstreams.find((item) => item.id === workstreamId)?.name;
  const disabled =
    movable.length === 0 ||
    !canOperate() ||
    !movable.every((thread) => sidebarProfilesController.canAssignThread(thread));
  const current = new Set(
    movable.map((thread) => profiles.profileIdByThreadKey.get(personalThreadKey(thread)) ?? null),
  );
  const only = current.size === 1 ? [...current][0] : undefined;
  return {
    items: [
      {
        id: "move-to-profile",
        label:
          threads.length > 1
            ? m(msg`Move to profile (${{ count: movable.length }})`)
            : m(msg("Move to profile")),
        disabled,
        ...(movable.length === 0
          ? {
              detail:
                threads.length === 1 && workstreamName
                  ? m(msg`Follows ${{ name: workstreamName }}`)
                  : m(msg("Follows Workstream")),
            }
          : {}),
        children: [
          ...profiles.profiles.map((profile) => ({
            id: `${PROFILE_PREFIX}${profile.id}` as const,
            label: profile.name,
            checked: only === profile.id,
            disabled,
          })),
          {
            id: NO_PROFILE,
            label: m(msg("No profile")),
            checked: only === null,
            disabled,
            separatorBefore: true,
          },
        ],
      },
    ],
    onAction: (action) => {
      if (!action.startsWith("profile:")) return false;
      if (canOperate())
        void putThreadsInProfile(
          movable,
          action === NO_PROFILE ? null : action.slice(PROFILE_PREFIX.length),
        );
      return true;
    },
  };
}
