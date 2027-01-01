import { useAtomValue } from "@effect/atom-react";
import type { SidebarProfile } from "@t3tools/contracts/jones/sidebarProfiles";
import { createPortal } from "react-dom";

import { ProfileSwatch } from "./ProfileSwatch";
import { profileDragGhostAtom } from "./profileDrag";

/** The profile under the pointer once it is dragged off its row, toward a pop-out pane. */
export function ProfileDragGhost({
  profiles,
  colors,
}: {
  readonly profiles: readonly SidebarProfile[];
  readonly colors: ReadonlyMap<string, string>;
}) {
  const ghost = useAtomValue(profileDragGhostAtom);
  const profile = ghost && profiles.find(({ id }) => id === ghost.profileId);
  if (!ghost || !profile) return null;
  return createPortal(
    <div
      aria-hidden
      data-profile-drag-ghost=""
      className="pointer-events-none fixed top-0 left-0 z-[100] flex max-w-56 items-center gap-1.5 rounded-full border border-border bg-popover px-2.5 py-1 text-xs font-medium text-popover-foreground shadow-lg"
      style={{ transform: `translate(${ghost.x + 10}px, ${ghost.y + 10}px)` }}
    >
      <ProfileSwatch color={colors.get(profile.id)!} icon={profile.icon} />
      <span className="truncate">{profile.name}</span>
    </div>,
    document.body,
  );
}
