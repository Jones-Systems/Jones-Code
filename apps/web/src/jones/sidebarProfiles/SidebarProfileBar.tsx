import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToFirstScrollableAncestor, restrictToHorizontalAxis } from "@dnd-kit/modifiers";
import { horizontalListSortingStrategy, SortableContext, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { SidebarProfile } from "@t3tools/contracts/jones/sidebarProfiles";
import { plural, useGT } from "gt-react";
import { ArrowLeftIcon, ArrowRightIcon, PencilIcon, PlusIcon, TrashIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Menu, MenuItem, MenuPopup, MenuSeparator } from "../../components/ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { ensureLocalApi } from "../../localApi";
import { personalStatusFilterColors } from "../workstreams/PersonalSidebarGroupHeader";
import type { ProfileBarView, ProfileMark } from "./filter";
import { showProfileFailure } from "./notices";
import { profileColors, profileInitial } from "./presentation";
import { ProfileEditor } from "./ProfileEditor";
import { ProfileSwitchMotion } from "./ProfileSwitchMotion";
import {
  clearDeletedSidebarProfile,
  selectSidebarProfile,
  sidebarProfilesController,
  useActiveSidebarProfile,
  useSidebarProfileChoice,
  useSidebarProfiles,
} from "./state";

const DRAG_MODIFIERS = [restrictToHorizontalAxis, restrictToFirstScrollableAncestor];
const NO_MARK: ProfileMark = { input: 0, done: 0 };

/** The row of circles that chooses which profile the sidebar shows. */
export function SidebarProfileBar({ marksKey }: { readonly marksKey: string }) {
  const gt = useGT();
  const { profiles, supported, canEdit } = useSidebarProfiles();
  const active = useActiveSidebarProfile();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const choice = useSidebarProfileChoice();
  const [editing, setEditing] = useState<{
    readonly profile: SidebarProfile | null;
    readonly anchor: Element;
  } | null>(null);
  const [menu, setMenu] = useState<{ readonly id: string; readonly anchor: Element } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  if (!supported || (profiles.length === 0 && !canEdit)) return null;

  const { marks, reveal } = JSON.parse(marksKey) as ProfileBarView;
  const shown =
    reveal?.choice === choice
      ? (profiles.find(({ id }) => id === reveal.profileId) ?? active)
      : active;
  const colors = profileColors(profiles);
  const menuIndex = profiles.findIndex((profile) => profile.id === menu?.id);
  const menuProfile = profiles[menuIndex];

  const move = async (offset: -1 | 1) => {
    if (!menuProfile) return;
    const result = await sidebarProfilesController.move(menuProfile.id, offset);
    if (!result.ok)
      showProfileFailure(gt`${{ name: menuProfile.name }} was not moved`, result.reason);
  };
  const drop = async ({ active, over }: DragEndEvent) => {
    if (!canEdit || !over || active.id === over.id) return;
    const profile = profiles.find((item) => item.id === active.id);
    const index = profiles.findIndex((item) => item.id === over.id);
    if (!profile || index < 0) return;
    const result = await sidebarProfilesController.moveTo(profile.id, index);
    if (!result.ok) showProfileFailure(gt`${{ name: profile.name }} was not moved`, result.reason);
  };
  const remove = async () => {
    if (!menuProfile) return;
    const { id, name } = menuProfile;
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Delete the profile “${{ name }}”?\nIts Workstreams and threads stay and appear in All.`,
    );
    if (!confirmed) return;
    const result = await sidebarProfilesController.remove(id);
    if (!result.ok) showProfileFailure(gt`${{ name }} was not deleted`, result.reason);
    else clearDeletedSidebarProfile(id);
  };

  return (
    <div className="flex items-center gap-1.5 px-2 pt-1" data-sidebar-profile-bar>
      <div
        role="group"
        aria-label={gt`Sidebar profiles`}
        // Vertical padding keeps rings and marks inside the scroller's clip.
        className="-mx-1 -my-1 flex min-w-0 items-center gap-1.5 overflow-x-auto p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        <ProfileCircle
          label={gt`All`}
          color={null}
          selected={shown === null}
          mark={shown === null ? NO_MARK : (marks[""] ?? NO_MARK)}
          onSelect={() => selectSidebarProfile(null)}
        >
          <span className="text-3xs tracking-tight">{gt`All`}</span>
        </ProfileCircle>
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={DRAG_MODIFIERS}
          onDragEnd={(event) => void drop(event)}
        >
          <SortableContext
            items={profiles.map(({ id }) => id)}
            strategy={horizontalListSortingStrategy}
          >
            {profiles.map((profile) => (
              <SortableProfile
                key={profile.id}
                id={profile.id}
                disabled={!canEdit || profiles.length < 2}
              >
                <ProfileCircle
                  label={profile.name}
                  color={colors.get(profile.id)!}
                  selected={shown?.id === profile.id}
                  mark={shown?.id === profile.id ? NO_MARK : (marks[profile.id] ?? NO_MARK)}
                  onSelect={() => selectSidebarProfile(profile.id)}
                  onEdit={canEdit ? (anchor) => setEditing({ profile, anchor }) : undefined}
                  onMenu={(anchor) => {
                    setMenu({ id: profile.id, anchor });
                    setMenuOpen(true);
                  }}
                >
                  {profileInitial(profile.name)}
                </ProfileCircle>
              </SortableProfile>
            ))}
          </SortableContext>
        </DndContext>
      </div>
      {canEdit ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={gt`New profile`}
                onClick={(event) => setEditing({ profile: null, anchor: event.currentTarget })}
                className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground/60 outline-hidden ring-ring transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset [-webkit-app-region:no-drag]"
              />
            }
          >
            <PlusIcon aria-hidden className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup side="top">
            {profiles.length === 0
              ? gt`New profile. Group Workstreams and threads, such as Work or Personal.`
              : gt`New profile`}
          </TooltipPopup>
        </Tooltip>
      ) : null}
      {menu && menuProfile ? (
        <Menu open={menuOpen} onOpenChange={setMenuOpen}>
          <MenuPopup
            anchor={menu.anchor}
            side="top"
            align="start"
            aria-label={gt`Actions for ${{ name: menuProfile.name }}`}
          >
            <MenuItem
              disabled={!canEdit}
              onClick={() => setEditing({ profile: menuProfile, anchor: menu.anchor })}
            >
              <PencilIcon aria-hidden /> {gt`Rename or change color…`}
            </MenuItem>
            <MenuItem disabled={!canEdit || menuIndex === 0} onClick={() => void move(-1)}>
              <ArrowLeftIcon aria-hidden /> {gt`Move left`}
            </MenuItem>
            <MenuItem
              disabled={!canEdit || menuIndex === profiles.length - 1}
              onClick={() => void move(1)}
            >
              <ArrowRightIcon aria-hidden /> {gt`Move right`}
            </MenuItem>
            <MenuSeparator />
            <MenuItem variant="destructive" disabled={!canEdit} onClick={() => void remove()}>
              <TrashIcon aria-hidden /> {gt`Delete profile…`}
            </MenuItem>
          </MenuPopup>
        </Menu>
      ) : null}
      {editing ? (
        <ProfileEditor
          key={editing.profile?.id ?? "new"}
          {...editing}
          onClose={() => setEditing(null)}
        />
      ) : null}
      <ProfileSwitchMotion
        name={shown?.name ?? gt`All`}
        color={shown ? colors.get(shown.id)! : null}
      />
    </div>
  );
}

function SortableProfile({
  id,
  disabled,
  children,
}: {
  readonly id: string;
  readonly disabled: boolean;
  readonly children: ReactNode;
}) {
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled,
  });
  return (
    <div
      ref={setNodeRef}
      {...listeners}
      data-sidebar-profile-dragging={isDragging ? "" : undefined}
      className={cn(
        "flex shrink-0 motion-reduce:transition-none!",
        isDragging && "relative z-10 cursor-grabbing",
      )}
      style={{ transform: CSS.Translate.toString(transform), transition }}
    >
      {children}
    </div>
  );
}

function ProfileCircle({
  label,
  color,
  selected,
  mark,
  onSelect,
  onEdit,
  onMenu,
  children,
}: {
  readonly label: string;
  /** Null for All, which stays neutral. */
  readonly color: string | null;
  readonly selected: boolean;
  readonly mark: ProfileMark;
  readonly onSelect: () => void;
  readonly onEdit?: ((anchor: Element) => void) | undefined;
  readonly onMenu?: ((anchor: Element) => void) | undefined;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const ref = useRef<HTMLButtonElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- brings a circle chosen by swipe into the scrolled row
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selected]);
  const status = [
    mark.input > 0
      ? gt`${plural({ count: mark.input }, { one: "1 needs you", other: "{count} need you" })}`
      : null,
    mark.done > 0 ? gt`${{ count: mark.done }} finished` : null,
  ].filter((part) => part !== null);
  const description = [label, ...status].join(" · ");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            ref={ref}
            type="button"
            aria-label={gt`Show ${{ description }}`}
            aria-pressed={selected}
            onClick={onSelect}
            onDoubleClick={onEdit && ((event) => onEdit(event.currentTarget))}
            onKeyDown={
              onMenu &&
              ((event) => {
                if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                  event.preventDefault();
                  onMenu(event.currentTarget);
                }
              })
            }
            onContextMenu={
              onMenu &&
              ((event) => {
                event.preventDefault();
                onMenu(event.currentTarget);
              })
            }
            className={cn(
              "relative inline-flex size-6 shrink-0 select-none items-center justify-center rounded-full text-xs font-semibold outline-hidden ring-ring transition-[background-color,box-shadow,color] focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-foreground [-webkit-app-region:no-drag]",
              color === null &&
                (selected ? "bg-foreground/15" : "bg-foreground/8 hover:bg-foreground/12"),
              selected
                ? "text-foreground ring-2 ring-inset forced-colors:outline-2 forced-colors:-outline-offset-2"
                : "text-foreground/65 hover:text-foreground",
            )}
            style={
              color === null
                ? selected
                  ? {
                      ["--tw-ring-color" as string]:
                        "color-mix(in srgb, var(--foreground) 65%, transparent)",
                    }
                  : undefined
                : {
                    backgroundColor: `color-mix(in srgb, ${color} ${selected ? 38 : 20}%, transparent)`,
                    ["--tw-ring-color" as string]: color,
                  }
            }
          />
        }
      >
        {children}
        {mark.input + mark.done > 0 ? (
          <span
            aria-hidden
            data-profile-mark={mark.input > 0 ? "input" : "done"}
            className={cn(
              "absolute -top-0.5 -right-0.5 size-2 rounded-full bg-current ring-2 ring-sidebar",
              personalStatusFilterColors[mark.input > 0 ? "input" : "done"],
            )}
          />
        ) : null}
      </TooltipTrigger>
      <TooltipPopup side="top">{description}</TooltipPopup>
    </Tooltip>
  );
}

export function SidebarProfileEmptyState({ name }: { readonly name: string }) {
  const gt = useGT();
  return (
    <>
      <span>{gt`No threads in ${{ name }} yet`}</span>
      <span>{gt`Right-click a Workstream or thread in All to move it here.`}</span>
    </>
  );
}
