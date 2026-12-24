import { useGT } from "gt-react";
import { ChevronDownIcon, CircleUserRoundIcon } from "lucide-react";
import { Button } from "../../components/ui/button";
import { Menu, MenuPopup, MenuTrigger } from "../../components/ui/menu";
import { ProfileRadioItems } from "./ProfileRadioItems";
import { ProfileSwatch } from "./ProfileSwatch";
import { profileColors } from "./presentation";
import { useSidebarProfiles } from "./state";

/** Chooses the profile in the "New Workstream" form; hidden until a profile exists. */
export function NewWorkstreamProfilePicker({
  value,
  onChange,
  disabled,
}: {
  readonly value: string | null;
  readonly onChange: (profileId: string | null) => void;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const { profiles, canEdit } = useSidebarProfiles();
  if (profiles.length === 0) return null;
  const selected = profiles.find((profile) => profile.id === value);
  const name = selected?.name ?? gt`No profile`;
  return (
    <Menu>
      <MenuTrigger
        render={<Button size="xs" variant="outline" />}
        className="min-w-0 shrink"
        aria-label={gt`Profile for new Workstream: ${{ name }}`}
        disabled={disabled || !canEdit}
      >
        {selected ? (
          <ProfileSwatch color={profileColors(profiles).get(selected.id)!} />
        ) : (
          <CircleUserRoundIcon aria-hidden />
        )}
        <span className="min-w-0 truncate">{name}</span>
        <ChevronDownIcon aria-hidden />
      </MenuTrigger>
      <MenuPopup align="start" className="max-w-[min(20rem,90vw)]">
        <ProfileRadioItems profiles={profiles} value={value} onChange={onChange} />
      </MenuPopup>
    </Menu>
  );
}
