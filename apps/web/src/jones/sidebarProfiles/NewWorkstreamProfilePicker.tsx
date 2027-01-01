import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import type { RefObject } from "react";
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
  rowRef,
}: {
  readonly value: string | null;
  readonly onChange: (profileId: string) => void;
  readonly disabled: boolean;
  /** The form row the menu lines up with and never grows wider than. */
  readonly rowRef: RefObject<HTMLElement | null>;
}) {
  const gt = useGT();
  const { profiles, canEdit } = useSidebarProfiles();
  const selected = profiles.find((profile) => profile.id === value);
  if (selected === undefined) return null;
  const { name } = selected;
  return (
    <Menu>
      <MenuTrigger
        render={<Button size="xs" variant="outline" />}
        className="min-w-0 shrink"
        aria-label={gt`Profile for new Workstream: ${{ name }}`}
        disabled={disabled || !canEdit}
      >
        <ProfileSwatch color={profileColors(profiles).get(selected.id)!} icon={selected.icon} />
        <span className="min-w-0 truncate">{name}</span>
        <ChevronDownIcon aria-hidden />
      </MenuTrigger>
      <MenuPopup align="start" anchor={rowRef} className="max-w-[min(20rem,var(--anchor-width))]">
        <ProfileRadioItems
          profiles={profiles}
          value={value}
          allowUnassigned={false}
          onChange={(id) => {
            if (id !== null) onChange(id);
          }}
        />
      </MenuPopup>
    </Menu>
  );
}
