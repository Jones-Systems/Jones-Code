import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { CircleUserRoundIcon } from "lucide-react";
import { ComposerContextLabel } from "../../components/ComposerContextLabel";
import { ComposerControl } from "../../components/chat/ComposerControl";
import { useComposerMenuProps } from "../../components/chat/composerEventScope";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../../components/ui/menu";
import { useComposerDraftStore, type DraftId } from "../../composerDraftStore";
import { useSidebarRowShown } from "../sidebarBottomBar/rows";
import { draftProfileId } from "./filter";
import { chooseDraftProfile } from "./draftProfile";
import { ProfileSwatch } from "./ProfileSwatch";
import { profileColors } from "./presentation";
import { sidebarProfilesController, useSidebarProfiles } from "./state";

/** Shows the profile a new thread will join, and lets the owner change it before sending. */
export function NewThreadProfilePicker({
  draftId,
  environmentId,
  disabled,
}: {
  readonly draftId: DraftId;
  readonly environmentId: EnvironmentId;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const composerMenuProps = useComposerMenuProps();
  const profiles = useSidebarProfiles();
  const profilesShown = useSidebarRowShown("profiles");
  const draft = useComposerDraftStore((store) => store.draftThreadsByThreadKey[draftId]);
  if (profiles.profiles.length === 0 || !draft) return null;
  const value = draftProfileId(profiles, draft);
  // With the circles hidden, only a draft that already chose a profile still says so.
  if (!profilesShown && (value === null || draft.newThreadWorkstreamId)) return null;
  // An environment that cannot store profiles still honors a Workstream's profile.
  const canChoose = sidebarProfilesController.canAssignThread({
    environmentId,
    id: draft.threadId,
  });
  if (!canChoose && value === null) return null;
  const colors = profileColors(profiles.profiles);
  const name = profiles.profiles.find((profile) => profile.id === value)?.name;
  return (
    <Menu>
      <MenuTrigger
        render={
          <ComposerControl
            size="sm"
            className="h-7 gap-1.5 px-2 text-xs font-normal text-foreground/85 hover:bg-accent hover:text-foreground sm:text-xs [&_[data-composer-label]]:leading-none"
          />
        }
        className="min-w-0 shrink justify-start"
        aria-label={name ? gt`Profile for new thread: ${{ name }}` : gt`Profile for new thread`}
        disabled={disabled || !canChoose}
        data-composer-context-control
        data-new-thread-profile
      >
        {value === null ? (
          <CircleUserRoundIcon aria-hidden className="size-3.5 shrink-0 text-inherit" />
        ) : (
          <ProfileSwatch color={colors.get(value)!} />
        )}
        <ComposerContextLabel>{name ?? gt`No profile`}</ComposerContextLabel>
      </MenuTrigger>
      <MenuPopup align="start" {...composerMenuProps}>
        <MenuRadioGroup
          value={value}
          onValueChange={(id: string | null) => chooseDraftProfile(draftId, id)}
        >
          {profiles.profiles.map((profile) => (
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
      </MenuPopup>
    </Menu>
  );
}
