import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { CircleUserRoundIcon } from "lucide-react";
import { ComposerContextLabel } from "../../components/ComposerContextLabel";
import { ComposerControl } from "../../components/chat/ComposerControl";
import { useComposerMenuProps } from "../../components/chat/composerEventScope";
import { Menu, MenuPopup, MenuTrigger } from "../../components/ui/menu";
import { Separator } from "../../components/ui/separator";
import { useComposerDraftStore, type DraftId } from "../../composerDraftStore";
import { useComposerWorkstreamStyle } from "../composer/composerWorkstreamStyle";
import { draftProfileId } from "./filter";
import { chooseDraftProfile } from "./draftProfile";
import { ProfileRadioItems } from "./ProfileRadioItems";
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
  const style = useComposerWorkstreamStyle();
  const draft = useComposerDraftStore((store) => store.draftThreadsByThreadKey[draftId]);
  if (profiles.profiles.length === 0 || !draft) return null;
  const value = draftProfileId(profiles, draft);
  // An environment that cannot store profiles still honors a Workstream's profile.
  const canChoose = sidebarProfilesController.canAssignThread({
    environmentId,
    id: draft.threadId,
  });
  if (!canChoose && value === null) return null;
  const colors = profileColors(profiles.profiles);
  const profile = profiles.profiles.find((profile) => profile.id === value);
  const name = profile?.name;
  return (
    <>
      {style === "subtle" ? (
        <Separator orientation="vertical" className="mx-0.5 h-3.5!" data-composer-context-control />
      ) : null}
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
          {profile ? (
            <ProfileSwatch color={colors.get(profile.id)!} icon={profile.icon} />
          ) : (
            <CircleUserRoundIcon aria-hidden className="size-3.5 shrink-0 text-inherit" />
          )}
          <ComposerContextLabel>{name ?? gt`No profile`}</ComposerContextLabel>
        </MenuTrigger>
        <MenuPopup align="start" {...composerMenuProps}>
          <ProfileRadioItems
            profiles={profiles.profiles}
            value={value}
            onChange={(id) => chooseDraftProfile(draftId, id)}
          />
        </MenuPopup>
      </Menu>
    </>
  );
}
