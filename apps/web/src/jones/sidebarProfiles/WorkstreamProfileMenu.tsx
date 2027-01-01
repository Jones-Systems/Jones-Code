import { useGT } from "gt-react";
import { CircleUserRoundIcon } from "lucide-react";
import { MenuItemDetail, MenuSub, MenuSubPopup, MenuSubTrigger } from "../../components/ui/menu";
import { ProfileRadioItems } from "./ProfileRadioItems";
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
  const current = profileIdByWorkstreamId.get(workstream.id) ?? null;
  return (
    <MenuSub>
      <MenuSubTrigger disabled={!canEdit}>
        <CircleUserRoundIcon aria-hidden /> {gt`Move to profile`}
        <MenuItemDetail>{profiles.find((profile) => profile.id === current)?.name}</MenuItemDetail>
      </MenuSubTrigger>
      <MenuSubPopup aria-label={gt`Move to profile`}>
        <ProfileRadioItems
          profiles={profiles}
          value={current}
          allowUnassigned={false}
          onChange={(id) => {
            if (id !== null) void putWorkstreamInProfile(workstream, id);
          }}
        />
      </MenuSubPopup>
    </MenuSub>
  );
}
