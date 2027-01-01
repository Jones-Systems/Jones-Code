import {
  SIDEBAR_PROFILE_NAME_MAX_LENGTH,
  type SidebarProfile,
  type SidebarProfileIcon,
} from "@t3tools/contracts/jones/sidebarProfiles";
import { useGT } from "gt-react";
import { ImagePlusIcon } from "lucide-react";
import { useRef, useState, type FormEvent, type RefObject } from "react";
import {
  initialProjectIconDraft,
  ProjectIconPicker,
  projectIconFromDraft,
} from "../../components/settings/ProjectIconPickerDialog";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import { lucideIconByName } from "../../lib/lucideIconByName";
import { cn } from "../../lib/utils";
import {
  personalWorkstreamAutomaticColors,
  PERSONAL_WORKSTREAM_PALETTE,
} from "../workstreams/personalRail";
import { profileFailureMessage } from "./notices";
import { profileCircleStyle, profileInitial } from "./presentation";
import { ProfileGlyph } from "./ProfileGlyph";
import { selectSidebarProfile, sidebarProfilesController, useSidebarProfiles } from "./state";

/** Creates a profile or saves the edits to an existing one together. */
export function ProfileEditor({
  profile,
  anchor,
  onClose,
}: {
  readonly profile: SidebarProfile | null;
  readonly anchor: Element;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { canEditIcons, profiles } = useSidebarProfiles();
  const nameRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const [name, setName] = useState(profile?.name ?? "");
  const [color, setColor] = useState(profile?.color ?? null);
  const [icon, setIcon] = useState<SidebarProfileIcon | null>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const title = profile ? gt`Edit profile` : gt`New profile`;

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (saving || !name.trim()) return;
    setSaving(true);
    setError(null);
    const changes = { name, color, ...(icon === undefined ? {} : { icon }) };
    const result = profile
      ? await sidebarProfilesController.update(profile.id, changes)
      : await sidebarProfilesController.create(changes);
    setSaving(false);
    if (!result.ok) {
      setError(profileFailureMessage(result.reason));
      return;
    }
    if (!profile && result.value) selectSidebarProfile(result.value.id);
    onClose();
  };

  const previewColor =
    color ?? (profile ? personalWorkstreamAutomaticColors(profiles).get(profile.id) : null) ?? null;

  return (
    <Popover open onOpenChange={(open) => !open && !saving && onClose()}>
      <PopoverPopup
        anchor={anchor}
        side="top"
        align="start"
        width="sm"
        aria-label={title}
        initialFocus={nameRef}
      >
        <form ref={formRef} className="flex flex-col gap-3" onSubmit={(event) => void save(event)}>
          <p className="text-sm font-medium">{title}</p>
          <div className="flex items-center gap-2">
            <ProfileIconControl
              name={name}
              color={previewColor}
              icon={icon === undefined ? profile?.icon : icon}
              anchor={formRef}
              canEdit={canEditIcons}
              saving={saving}
              onChange={setIcon}
            />
            <Input
              ref={nameRef}
              nativeInput
              size="sm"
              value={name}
              maxLength={SIDEBAR_PROFILE_NAME_MAX_LENGTH}
              placeholder={gt`Name`}
              aria-label={gt`Profile name`}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </div>
          {!canEditIcons ? (
            <p className="text-xs text-muted-foreground">
              {profileFailureMessage("icon_update_required")}
            </p>
          ) : null}
          <div role="radiogroup" aria-label={gt`Profile color`} className="flex flex-wrap gap-1.5">
            {[{ label: gt`Automatic`, color: null }, ...PERSONAL_WORKSTREAM_PALETTE].map(
              (option) => (
                <label
                  key={option.label}
                  className={cn(
                    "relative inline-flex h-5 cursor-pointer items-center justify-center rounded-full ring-foreground/80 ring-inset has-checked:ring-2 has-focus-visible:outline-2 has-focus-visible:-outline-offset-4 has-focus-visible:outline-foreground",
                    option.color === null
                      ? "border px-2 text-2xs text-muted-foreground"
                      : "w-5 forced-colors:border",
                  )}
                  style={option.color === null ? undefined : { backgroundColor: option.color }}
                >
                  <input
                    type="radio"
                    name="profile-color"
                    className="sr-only"
                    aria-label={option.label}
                    checked={color === option.color}
                    onChange={() => setColor(option.color)}
                  />
                  {option.color === null ? option.label : null}
                </label>
              ),
            )}
          </div>
          {error ? (
            <p role="alert" className="text-xs text-destructive-foreground">
              {error}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button type="button" size="xs" variant="ghost" disabled={saving} onClick={onClose}>
              {gt`Cancel`}
            </Button>
            <Button type="submit" size="xs" disabled={saving || !name.trim()}>
              {profile ? gt`Save` : gt`Create`}
            </Button>
          </div>
        </form>
      </PopoverPopup>
    </Popover>
  );
}

function ProfileIconControl({
  name,
  color,
  icon,
  anchor,
  canEdit,
  saving,
  onChange,
}: {
  readonly name: string;
  readonly color: string | null;
  readonly icon: SidebarProfileIcon | null | undefined;
  readonly anchor: RefObject<HTMLFormElement | null>;
  readonly canEdit: boolean;
  readonly saving: boolean;
  readonly onChange: (icon: SidebarProfileIcon | null) => void;
}) {
  const gt = useGT();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const label = gt`Choose profile icon`;
  const initial = profileInitial(name);
  return (
    <Popover open={open && canEdit} onOpenChange={setOpen}>
      <PopoverTrigger
        ref={trigger}
        type="button"
        aria-label={label}
        title={canEdit ? label : profileFailureMessage("icon_update_required")}
        disabled={!canEdit || saving}
        render={
          <button
            className={cn(
              "inline-flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold text-foreground ring-2 ring-inset outline-hidden focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring enabled:cursor-pointer disabled:opacity-65",
              color === null && "bg-foreground/15",
            )}
            style={profileCircleStyle(color, true)}
          />
        }
      >
        <ProfileGlyph
          icon={icon}
          fallback={initial || <ImagePlusIcon aria-hidden className="size-3.5" />}
        />
      </PopoverTrigger>
      <PopoverPopup
        anchor={anchor}
        side="right"
        width="md"
        align="start"
        sideOffset={24}
        padding="compact"
        aria-label={label}
        finalFocus={trigger}
      >
        <ProfileIconChoices
          icon={icon}
          onChoose={(next) => {
            onChange(next);
            setOpen(false);
          }}
        />
      </PopoverPopup>
    </Popover>
  );
}

function ProfileIconChoices({
  icon,
  onChoose,
}: {
  readonly icon: SidebarProfileIcon | null | undefined;
  readonly onChoose: (icon: SidebarProfileIcon | null) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(() =>
    initialProjectIconDraft(icon?.kind === "lucide" ? { ...icon, color: "gray" } : icon, ""),
  );
  const picked = projectIconFromDraft(draft);
  const choice =
    picked?.kind === "emoji"
      ? picked
      : picked?.kind === "lucide" && lucideIconByName(picked.name)
        ? { kind: "lucide" as const, name: picked.name }
        : null;
  const choose = () => {
    if (choice) onChoose(choice);
  };
  return (
    <div className="space-y-3">
      <ProjectIconPicker
        glyphOnly
        draft={draft}
        savedIcon={icon?.kind === "lucide" ? icon.name : null}
        onDraftChange={setDraft}
        onEnter={choose}
      />
      <div className="flex flex-wrap justify-between gap-2 border-t border-border pt-2">
        <Button type="button" size="xs" variant="ghost" onClick={() => onChoose(null)}>
          {gt`Use first letter`}
        </Button>
        <Button type="button" size="xs" disabled={!choice} onClick={choose}>
          {gt`Use icon`}
        </Button>
      </div>
    </div>
  );
}
