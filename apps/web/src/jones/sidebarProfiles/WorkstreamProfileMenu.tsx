import { useGT } from "gt-react";
import { CircleUserRoundIcon } from "lucide-react";
import {
  MenuItemDetail,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
} from "../../components/ui/menu";
import { ProfileSwatch } from "./ProfileSwatch";
import { profileColors } from "./presentation";
import { useSidebarProfiles } from "./state";
import { putWorkstreamInProfile } from "./workstreamMembership";

/** "Move to profile" in a Workstream's menu. Its threads follow it. */
export function WorkstreamProfileMenu({
  workstream,
}: {
  readonly workstream: { readonly id: string; readonly name: string };
}) {
  const gt = useGT();
  const { profiles, profileIdByWorkstreamId, canEdit } = useSidebarProfiles();
  if (profiles.length === 0) return null;
  const colors = profileColors(profiles);
  const current = profileIdByWorkstreamId.get(workstream.id) ?? null;
  return (
    <MenuSub>
      <MenuSubTrigger disabled={!canEdit}>
        <CircleUserRoundIcon aria-hidden /> {gt`Move to profile`}
        <MenuItemDetail>{profiles.find((profile) => profile.id === current)?.name}</MenuItemDetail>
      </MenuSubTrigger>
      <MenuSubPopup aria-label={gt`Move to profile`}>
        <MenuRadioGroup
          value={current}
          onValueChange={(id: string | null) => void putWorkstreamInProfile(workstream, id)}
        >
          {profiles.map((profile) => (
            <MenuRadioItem key={profile.id} value={profile.id} closeOnClick>
              <span className="flex items-center gap-2">
                <ProfileSwatch color={colors.get(profile.id)!} />
                <span className="min-w-0 flex-1 truncate">{profile.name}</span>
                <MenuRadioItemIndicator />
              </span>
            </MenuRadioItem>
          ))}
          <MenuSeparator />
          <MenuRadioItem value={null} closeOnClick>
            <span className="flex items-center gap-2">
              <span className="min-w-0 flex-1">{gt`No profile`}</span>
              <MenuRadioItemIndicator />
            </span>
          </MenuRadioItem>
        </MenuRadioGroup>
      </MenuSubPopup>
    </MenuSub>
  );
}
