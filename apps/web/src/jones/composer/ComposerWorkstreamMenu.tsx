import type { SidebarProfilesState } from "@t3tools/client-runtime/jones/sidebarProfiles";
import type { PersonalWorkstreamView } from "@t3tools/client-runtime/jones/workstreams/personal";
import { useGT } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { composerFloatingLayerProps } from "../../components/chat/composerEventScope";
import { MenuSearchInput } from "../../components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { ProfileSwatch } from "../sidebarProfiles/ProfileSwatch";
import { profileColors } from "../sidebarProfiles/presentation";
import type { WorkstreamNameIconProject } from "../workstreams/WorkstreamNameIconPicker";
import { showPersonalFailure } from "../workstreams/personalNotifications";
import { findWorkstreamNameIconProject } from "../workstreams/workstreamNameIconMenuImages";
import {
  WorkstreamPickerOption,
  WorkstreamPickerTooltip,
  workstreamPickerRowClass,
} from "./WorkstreamPickerOption";
import { availableComposerWorkstreams } from "./newThreadWorkstream";
import { groupComposerWorkstreams } from "./workstreamGroups";
import { useWorkstreamPickerAnchor, workstreamPickerLayout } from "./workstreamPickerLayout";

const PROFILE_HOVER_MS = 140;
const enabledRows = (container: HTMLElement | null) =>
  Array.from(container?.querySelectorAll<HTMLButtonElement>("button:enabled") ?? []);

export function ComposerWorkstreamMenu({
  trigger,
  triggerLabel,
  disabled,
  profileState,
  initialProfileId,
  workstreams,
  selectedId,
  unassignedLabel,
  nameIconProjects,
  canCreate,
  onChoose,
  onCreate,
}: {
  trigger: ReactElement;
  triggerLabel: string;
  disabled: boolean;
  profileState: SidebarProfilesState;
  initialProfileId: string | null;
  workstreams: readonly PersonalWorkstreamView[];
  selectedId: string | null;
  unassignedLabel: string;
  nameIconProjects: readonly WorkstreamNameIconProject[];
  canCreate: boolean;
  onChoose: (id: string | null) => void;
  onCreate: (name: string, shownProfileId: string | null) => Promise<boolean>;
}) {
  const gt = useGT();
  const owner = useOwnerWindow();
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const profilesRef = useRef<HTMLDivElement>(null);
  const optionsRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const hoverTimer = useRef<number | undefined>(undefined);
  const createPending = useRef(false);
  const [open, setOpen] = useState(false);
  const [openedAt, setOpenedAt] = useState(Date.now);
  const [query, setQuery] = useState("");
  const [browsedProfileId, setBrowsedProfileId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const { anchor, measure } = useWorkstreamPickerAnchor(triggerRef, open);

  const { profiles, profileIdByWorkstreamId } = profileState;
  const { sorted, byProfile, names } = groupComposerWorkstreams(
    availableComposerWorkstreams(workstreams, openedAt),
    profileState,
  );
  const shownProfileId =
    [
      browsedProfileId,
      initialProfileId,
      selectedId === null ? null : profileIdByWorkstreamId.get(selectedId),
    ].find((candidate): candidate is string => candidate != null && byProfile.has(candidate)) ??
    profiles.find(({ id }) => byProfile.get(id)?.length)?.id ??
    profiles[0]?.id ??
    null;
  const profileLayout = anchor && workstreamPickerLayout(anchor, profiles.length > 0);
  const hasProfileStrip = profiles.length > 0 && profileLayout?.profileLayout === "strip";
  const profileSwatches = profileColors(profiles);
  const trimmed = query.trim();
  const searching = trimmed.length > 0;
  const searchText = trimmed.toLocaleLowerCase();
  const shownWorkstreams = searching
    ? sorted.filter(({ name }) => name.toLocaleLowerCase().includes(searchText))
    : shownProfileId === null
      ? sorted
      : (byProfile.get(shownProfileId) ?? []);
  const createOffered = searching && shownWorkstreams.length === 0 && canCreate;
  const visibleRows = Math.min(
    9,
    Math.max(
      3,
      profiles.length,
      ...Array.from(byProfile.values(), (group) => group.length),
      profiles.length === 0 ? sorted.length : 0,
    ),
  );
  const heightRows = visibleRows + (hasProfileStrip ? 2 : 1);
  const verticalPadding = hasProfileStrip ? "4.25rem" : "3.75rem";

  function cancelHover() {
    owner.clearTimeout(hoverTimer.current);
    hoverTimer.current = undefined;
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancels the owner window's hover timer when this picker unmounts.
  useEffect(() => () => owner.clearTimeout(hoverTimer.current), [owner, hoverTimer]);

  function browse(profileId: string) {
    cancelHover();
    setBrowsedProfileId(profileId);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }

  function scheduleHover(profileId: string) {
    cancelHover();
    if (profileId !== shownProfileId) {
      hoverTimer.current = owner.setTimeout(() => browse(profileId), PROFILE_HOVER_MS);
    }
  }

  function choose(id: string | null) {
    if (disabled || createPending.current) return;
    cancelHover();
    setOpen(false);
    onChoose(id);
  }

  async function create() {
    if (disabled || !createOffered || createPending.current) return;
    createPending.current = true;
    cancelHover();
    setCreating(true);
    let created: boolean | undefined;
    try {
      created = await onCreate(trimmed, shownProfileId);
    } catch {
      created = undefined;
    }
    createPending.current = false;
    setCreating(false);
    if (created === undefined) {
      showPersonalFailure({
        action: "create",
        reason: "unconfirmed",
        environmentId: null,
        dedupeKey: "create:composer:unconfirmed",
      });
    }
    if (created) setOpen(false);
    else searchRef.current?.focus();
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    const { key, target } = event;
    if (
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.nativeEvent.isComposing
    )
      return;
    const inProfiles = profilesRef.current?.contains(target as Node) ?? false;
    const inSearch = target === searchRef.current;
    let next: HTMLElement | null | undefined;

    if (key === "ArrowLeft" && !inProfiles && (!inSearch || !query)) {
      next = profilesRef.current?.querySelector<HTMLButtonElement>(
        'button[aria-pressed="true"]:enabled',
      );
    } else if (key === "ArrowRight" && inProfiles) {
      next = enabledRows(optionsRef.current)[0] ?? searchRef.current;
    } else if (key === "ArrowDown" || key === "ArrowUp") {
      const rows = enabledRows(inProfiles ? profilesRef.current : optionsRef.current);
      const index = rows.findIndex((row) => row === target);
      if (index === -1) next = key === "ArrowDown" ? rows[0] : rows.at(-1);
      else if (!inProfiles && index === 0 && key === "ArrowUp") next = searchRef.current;
      else next = rows[(index + (key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length];
    }

    if (next) {
      event.preventDefault();
      event.stopPropagation();
      cancelHover();
      next.focus();
    }
  }

  function changeOpen(next: boolean) {
    if (createPending.current) return;
    cancelHover();
    if (next) {
      measure();
      // oxlint-disable-next-line react/purity -- This event handler samples the clock when the popup opens to omit snoozed Workstreams.
      setOpenedAt(Date.now());
      setQuery("");
      setBrowsedProfileId(null);
    }
    setOpen(next);
  }

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger
        ref={triggerRef}
        render={trigger}
        className="min-w-0 shrink justify-start"
        aria-label={triggerLabel}
        disabled={disabled}
        data-composer-context-control
      />
      {profileLayout ? (
        <PopoverPopup
          {...composerFloatingLayerProps}
          aria-label={gt`Choose Workstream`}
          aria-busy={creating || undefined}
          align="start"
          alignOffset={profileLayout.alignOffset}
          collisionAvoidance={{ side: "flip", align: "none", fallbackAxisSide: "none" }}
          padding="none"
          motion="none"
          style={{ width: profileLayout.popupWidth }}
          initialFocus={(interaction) => (interaction === "touch" ? true : searchRef.current)}
          finalFocus={triggerRef}
          onKeyDownCapture={(event) => {
            if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
            // Nested row tooltips also handle Escape; the picker closes with a single press.
            event.preventDefault();
            event.stopPropagation();
            changeOpen(false);
          }}
          onKeyDown={onKeyDown}
        >
          <div
            className={cn(
              "flex max-h-[calc(var(--available-height)-2px)] w-full [--workstream-picker-row-height:--spacing(8)] sm:[--workstream-picker-row-height:--spacing(7)]",
              hasProfileStrip && "flex-col-reverse in-data-[side=top]:flex-col",
            )}
            style={{
              height: `calc(${heightRows} * var(--workstream-picker-row-height) + ${verticalPadding})`,
            }}
          >
            {profiles.length > 0 ? (
              <div
                ref={profilesRef}
                role="group"
                aria-label={gt`Profiles`}
                data-composer-workstream-profiles
                data-layout={profileLayout.profileLayout}
                style={
                  profileLayout.profileWidth ? { width: profileLayout.profileWidth } : undefined
                }
                className={cn(
                  "flex min-h-0 shrink-0 border-border/70 bg-muted/30 p-1",
                  profileLayout.profileLayout === "strip"
                    ? "overflow-x-auto border-t in-data-[side=top]:border-t-0 in-data-[side=top]:border-b"
                    : "flex-col overflow-y-auto border-r",
                )}
              >
                {profiles.map((profile, index) => {
                  const countId = `${id}-count-${index}`;
                  return (
                    <WorkstreamPickerTooltip
                      key={profile.id}
                      label={profile.name}
                      always={profileLayout.profileLayout !== "column"}
                      render={
                        <button
                          type="button"
                          aria-label={profile.name}
                          aria-describedby={countId}
                          aria-pressed={profile.id === shownProfileId}
                          disabled={disabled || creating}
                          className={cn(
                            workstreamPickerRowClass,
                            "flex min-w-0 shrink-0 items-center gap-2 aria-pressed:bg-foreground/[0.08] aria-pressed:font-medium",
                            profileLayout.profileLayout === "column" ? "px-2" : "justify-center",
                            hasProfileStrip && "min-w-8",
                          )}
                          onClick={() => browse(profile.id)}
                          onPointerEnter={(event) => {
                            if (event.pointerType !== "touch" && !createPending.current)
                              scheduleHover(profile.id);
                          }}
                          onPointerMove={(event) => {
                            // Keep waiting while the pointer moves diagonally toward Workstreams.
                            if (event.movementX > 0 && hoverTimer.current !== undefined)
                              scheduleHover(profile.id);
                          }}
                          onPointerLeave={cancelHover}
                        />
                      }
                    >
                      <ProfileSwatch color={profileSwatches.get(profile.id)!} icon={profile.icon} />
                      <span
                        data-workstream-picker-label
                        className={cn(
                          "min-w-0 truncate",
                          profileLayout.profileLayout !== "column" && "sr-only",
                        )}
                      >
                        {profile.name}
                      </span>
                      <span
                        id={countId}
                        className={cn(
                          "ml-auto text-xs text-muted-foreground tabular-nums",
                          profileLayout.profileLayout !== "column" && "sr-only",
                        )}
                      >
                        <span className="sr-only">{gt`Open Workstreams`} </span>
                        {byProfile.get(profile.id)?.length ?? 0}
                      </span>
                    </WorkstreamPickerTooltip>
                  );
                })}
              </div>
            ) : null}
            <div data-composer-workstream-options className="flex min-h-0 min-w-0 flex-1 flex-col">
              <MenuSearchInput
                ref={searchRef}
                aria-label={gt`Search Workstreams`}
                placeholder={gt`Search Workstreams`}
                maxLength={160}
                readOnly={creating}
                busy={creating}
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  if (scrollRef.current) scrollRef.current.scrollTop = 0;
                }}
              />
              <div ref={optionsRef} className="flex min-h-0 flex-1 flex-col p-1">
                {createOffered ? (
                  <WorkstreamPickerTooltip
                    label={trimmed}
                    render={
                      <button
                        type="button"
                        disabled={disabled || creating}
                        className={cn(
                          workstreamPickerRowClass,
                          "flex w-full min-w-0 items-center gap-2 px-2 py-1",
                        )}
                        onClick={() => void create()}
                      />
                    }
                  >
                    <PlusIcon aria-hidden className="size-3.5 shrink-0" />
                    <span
                      className="truncate"
                      data-workstream-picker-label
                    >{gt`Create “${{ name: trimmed }}”`}</span>
                  </WorkstreamPickerTooltip>
                ) : shownWorkstreams.length === 0 ? (
                  <div
                    role="status"
                    className="px-2 py-1 text-sm text-muted-foreground"
                  >{gt`No Workstreams found`}</div>
                ) : null}
                <div
                  role="listbox"
                  aria-label={gt`Workstreams`}
                  className="flex min-h-0 flex-1 flex-col"
                >
                  <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
                    {shownWorkstreams.map((workstream) => {
                      const iconProject = findWorkstreamNameIconProject(
                        nameIconProjects,
                        workstream,
                      );
                      const profileId = profileIdByWorkstreamId.get(workstream.id);
                      const profileName =
                        profileId === undefined ? undefined : names.get(profileId);
                      return (
                        <WorkstreamPickerOption
                          key={workstream.id}
                          label={workstream.name}
                          selected={workstream.id === selectedId}
                          icon={
                            iconProject ? (
                              <ProjectFavicon project={iconProject} className="size-4 shrink-0" />
                            ) : null
                          }
                          profileName={
                            searching && profiles.length > 0
                              ? (profileName ?? gt`No profile`)
                              : undefined
                          }
                          disabled={disabled || creating}
                          onSelect={() => choose(workstream.id)}
                        />
                      );
                    })}
                  </div>
                  <div aria-hidden className="mx-2 my-1 h-px shrink-0 bg-border" />
                  <WorkstreamPickerOption
                    label={unassignedLabel}
                    selected={selectedId === null}
                    disabled={disabled || creating}
                    onSelect={() => choose(null)}
                  />
                </div>
              </div>
            </div>
          </div>
        </PopoverPopup>
      ) : null}
    </Popover>
  );
}
