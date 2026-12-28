import type { SidebarProfile } from "@t3tools/contracts/jones/sidebarProfiles";
import { useGT } from "gt-react";
import {
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
} from "../../components/ui/menu";
import { ProfileSwatch } from "./ProfileSwatch";
import { profileColors } from "./presentation";

/** Only loose threads can choose "No profile". */
export function ProfileRadioItems({
  profiles,
  value,
  onChange,
  allowUnassigned = true,
}: {
  readonly profiles: readonly SidebarProfile[];
  readonly value: string | null;
  readonly onChange: (profileId: string | null) => void;
  readonly allowUnassigned?: boolean;
}) {
  const gt = useGT();
  const colors = profileColors(profiles);
  return (
    <MenuRadioGroup value={value} onValueChange={(id: string | null) => onChange(id)}>
      {profiles.map((profile) => (
        <MenuRadioItem key={profile.id} value={profile.id} closeOnClick>
          <span className="flex items-center gap-2">
            <ProfileSwatch color={colors.get(profile.id)!} icon={profile.icon} />
            <span
              className="min-w-0 flex-1 truncate"
              // Names the profile in full on hover only when it is cut off.
              onPointerEnter={({ currentTarget: name }) => {
                name.title = name.scrollWidth > name.clientWidth ? profile.name : "";
              }}
            >
              {profile.name}
            </span>
            <MenuRadioItemIndicator />
          </span>
        </MenuRadioItem>
      ))}
      {allowUnassigned ? (
        <>
          <MenuSeparator />
          <MenuRadioItem value={null} closeOnClick>
            <span className="flex items-center gap-2">
              <span className="min-w-0 flex-1">{gt`No profile`}</span>
              <MenuRadioItemIndicator />
            </span>
          </MenuRadioItem>
        </>
      ) : null}
    </MenuRadioGroup>
  );
}
