import {
  SIDEBAR_PROFILE_NAME_MAX_LENGTH,
  type SidebarProfile,
} from "@t3tools/contracts/jones/sidebarProfiles";
import { useGT } from "gt-react";
import { useRef, useState, type FormEvent } from "react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Popover, PopoverPopup } from "../../components/ui/popover";
import { cn } from "../../lib/utils";
import { PERSONAL_WORKSTREAM_PALETTE } from "../workstreams/personalRail";
import { profileFailureMessage } from "./notices";
import { selectSidebarProfile, sidebarProfilesController } from "./state";

/** Creates a profile, or changes the name and color of an existing one. */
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
  const nameRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(profile?.name ?? "");
  const [color, setColor] = useState(profile?.color ?? null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const title = profile ? gt`Edit profile` : gt`New profile`;

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (saving || !name.trim()) return;
    setSaving(true);
    setError(null);
    const result = profile
      ? await sidebarProfilesController.update(profile.id, { name, color })
      : await sidebarProfilesController.create({ name, color });
    setSaving(false);
    if (!result.ok) {
      setError(profileFailureMessage(result.reason));
      return;
    }
    if (!profile && result.value) selectSidebarProfile(result.value.id);
    onClose();
  };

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
        <form className="flex flex-col gap-3" onSubmit={(event) => void save(event)}>
          <p className="text-sm font-medium">{title}</p>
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
