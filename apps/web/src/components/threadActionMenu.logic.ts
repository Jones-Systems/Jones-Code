import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import type { KeybindingCommand } from "@t3tools/contracts/keybindings";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";
import type { ProfileMenuId } from "../jones/sidebarProfiles/threadProfileMenu";
import type { EnvironmentScopeAccess } from "../state/session";

export type ThreadActionMenuId =
  | "environment-access-status"
  | "find"
  | "popout"
  | "new-thread-on-branch"
  | "filter-by-project"
  | "turn-into-project"
  | "project-settings"
  | "pin"
  | "unpin"
  | "always-show"
  | "stop-always-show"
  | "stop-thread"
  | "settle"
  | "unsettle"
  | "auto-settle"
  | "auto-settle:enabled"
  | "auto-settle:disabled"
  | "snooze"
  | `snooze:${string}`
  | "unsnooze"
  | "assign-thread"
  | `assign-workstream:${string}`
  | ProfileMenuId
  | GroupMenuId
  | "rename"
  | "regenerate-title"
  | "mark-unread"
  | "organize"
  | "hand-off"
  | "share-guest"
  | "move-workspace"
  | "continue-elsewhere"
  | "copy"
  | "copy-path"
  | "copy-branch"
  | "copy-thread"
  | "copy-thread-id"
  | "archive"
  | "delete";

/** `group` opens the dialog. `group:<id>` joins that group. `groups` is the submenu itself. */
export type GroupMenuId = "groups" | "group" | `group:${string}` | "ungroup";

export type DraftActionMenuId =
  | "copy"
  | "copy-path"
  | "copy-branch"
  | "project-settings"
  | "discard";

export function buildDraftActionMenuItems(
  options: {
    readonly hasPath: boolean;
    readonly hasBranch: boolean;
    readonly hasProject: boolean;
  },
  resolve: MessageResolver = mSource,
): ReadonlyArray<ContextMenuItem<DraftActionMenuId>> {
  return [
    {
      id: "copy",
      label: resolve(msg({ context: "submenu of things to copy" })`Copy`),
      icon: "copy",
      disabled: !options.hasPath && !options.hasBranch,
      children: [
        ...(options.hasPath
          ? [
              {
                id: "copy-path" as const,
                label: resolve(msg({ context: "copy the file path" })`Path`),
                icon: "folder",
              },
            ]
          : []),
        ...(options.hasBranch
          ? [
              {
                id: "copy-branch" as const,
                label: resolve(msg({ context: "copy the git branch name" })`Branch`),
                icon: "git-branch",
              },
            ]
          : []),
      ],
    },
    ...(options.hasProject
      ? [
          {
            id: "project-settings" as const,
            label: resolve(msg("Project settings")),
            icon: "settings",
          },
        ]
      : []),
    {
      id: "discard",
      label: resolve(msg("Discard draft")),
      icon: "trash",
      destructive: true,
      separatorBefore: true,
    },
  ];
}

export interface ThreadActionMenuState {
  /** Jones Workstreams: the "Assign thread" submenu's entries. */
  readonly assignmentItems?: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> | undefined;
  /** Jones sidebar profiles: the "Move to profile" entry. */
  readonly profileItems?: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>;
  readonly canOperate: boolean;
  /** Settle, snooze and their undo stay available until the host denies the operate scope. */
  readonly canTriage?: boolean;
  /** Explains, as a disabled first entry, why a read-only menu cannot change the thread. */
  readonly environmentAccessStatus?: EnvironmentScopeAccess["status"];
  readonly canFind?: boolean;
  /** Labs pop-out windows are on, or the thread has a window to return from. */
  readonly canPopout?: boolean;
  readonly isPoppedOut?: boolean;
  /** False where no inline title editor is rendered, such as sidebar search results. */
  readonly canRename?: boolean;
  readonly grouped?: boolean;
  /** The groups this thread can join. */
  readonly groups?: ReadonlyArray<ThreadGroup>;
  readonly branch: string | null;
  readonly projectFilter?: {
    readonly label: string;
    readonly isActive: boolean;
  } | null;
  readonly isPinned: boolean;
  /** Jones Workstreams: keeps the thread visible even when its Workstream is collapsed or trimmed. */
  readonly isAlwaysShow?: boolean;
  readonly isSettled: boolean;
  readonly autoSettleEnabled: boolean;
  readonly isSnoozed: boolean;
  readonly canSnoozeNow: boolean;
  readonly isRegeneratingTitle: boolean;
  /** Archive rejects attached providers, so disable it while running. */
  readonly isRunning: boolean;
  /** The server marks unread against the latest run's completion, so in-flight runs cannot be. */
  readonly hasCompletedRun: boolean;
  /** False when `thread.toggleRead` would mark read or refuse, so hide its hint on Mark unread. */
  readonly canToggleUnread?: boolean;
  readonly supports: {
    readonly settlement: boolean;
    readonly autoSettleOptOut: boolean;
    readonly snooze: boolean;
    readonly pinning: boolean;
    readonly alwaysShow?: boolean;
    readonly titleRegeneration: boolean;
  };
  readonly snoozePresets: ReadonlyArray<SnoozePreset>;
  /** Guest links need their own grant, so the caller checks it instead of `canOperate`. */
  readonly canShareWithGuest?: boolean;
  /** The thread's machine offers links, this client may move threads, and no move is under way. */
  readonly canContinueElsewhere?: boolean;
  readonly canMoveWorkspace?: boolean;
  /** A No project thread with its own folder, on a server that can promote it. */
  readonly canTurnIntoProject?: boolean;
  /** Only for the open thread's menu: elsewhere these shortcuts would act on another thread. */
  readonly shortcutLabel?: (command: KeybindingCommand) => string | null;
  /** Electron accelerator counterpart so native context menus right-align and dim shortcuts. */
  readonly shortcutAccelerator?: (command: KeybindingCommand) => string | null;
}

/**
 * The sidebar row menu leaves out header-only actions such as Find and Auto-settle. Group choices
 * open the group dialog, which lists the groups itself.
 */
export type SidebarThreadMenuState = Omit<
  ThreadActionMenuState,
  "canFind" | "autoSettleEnabled" | "groups" | "supports"
> & {
  readonly supports: Omit<ThreadActionMenuState["supports"], "autoSettleOptOut">;
  /** Delete asks first only while the confirm setting is on, so only then does it read Delete…. */
  readonly confirmsDelete: boolean;
};

/**
 * Local navigation, read markers, and copying remain available to read-only clients. Organize and
 * Hand off are only submenus; their children decide.
 */
export function threadActionRequiresOperate(action: ThreadActionMenuId): boolean {
  return ![
    "find",
    "organize",
    "hand-off",
    "popout",
    "new-thread-on-branch",
    "project-settings",
    "mark-unread",
    "share-guest",
    "copy",
    "copy-path",
    "copy-branch",
    "copy-thread",
    "copy-thread-id",
  ].includes(action);
}

/**
 * A stopped run and a scheduled check that said nothing have no result of their own to mark
 * unread, so the menus leave the action out after one.
 */
export function canMarkLatestRunUnread(
  run: { readonly status: string; readonly completedAt?: string | null } | null | undefined,
  source?: { readonly latestRunQuiet?: boolean | undefined } | undefined,
): boolean {
  return (
    run?.completedAt != null &&
    run.status !== "interrupted" &&
    run.status !== "cancelled" &&
    source?.latestRunQuiet !== true
  );
}

export function isThreadTriageAction(action: string): boolean {
  return (
    action === "settle" ||
    action === "unsettle" ||
    action === "snooze" ||
    action === "unsnooze" ||
    action.startsWith("snooze:")
  );
}

/** Lists the groups to join. With none to join, the entry opens the dialog for a new group. */
export function buildGroupMenuItems(
  state: {
    readonly grouped: boolean;
    readonly groups: ReadonlyArray<ThreadGroup>;
    readonly disabled?: boolean;
  },
  resolve: MessageResolver = mSource,
): ReadonlyArray<ContextMenuItem<GroupMenuId>> {
  const { grouped, groups } = state;
  const lock = state.disabled ? { disabled: true } : {};
  return [
    groups.length === 0
      ? {
          id: "group",
          label: grouped ? resolve(msg("Move to group…")) : resolve(msg("Add to group…")),
          icon: "list-tree",
          ...lock,
        }
      : {
          id: "groups",
          label: grouped ? resolve(msg("Move to group")) : resolve(msg("Add to group")),
          icon: "list-tree",
          ...lock,
          children: [
            ...groups.map((group) => ({
              id: `group:${group.id}` as const,
              label: group.name,
              ...lock,
            })),
            { id: "group", label: resolve(msg("New group…")), separatorBefore: true, ...lock },
          ],
        },
    ...(grouped
      ? [
          {
            id: "ungroup" as const,
            label: resolve(msg("Remove from group")),
            icon: "ungroup",
            ...lock,
          },
        ]
      : []),
  ];
}

const ENVIRONMENT_ACCESS_LABELS = {
  checking: "Checking access to this environment…",
  check_failed: "Couldn't check access to this environment. Refresh to retry.",
  signed_out: "Sign in to this environment to change threads.",
  scope_missing: "This connection can't change threads.",
} as const;

/** Jones: a disabled first entry that says why this menu cannot change the thread. */
function environmentAccessItems(
  state: Pick<ThreadActionMenuState, "canOperate" | "environmentAccessStatus">,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  return !state.canOperate &&
    state.environmentAccessStatus &&
    state.environmentAccessStatus !== "granted"
    ? [
        {
          id: "environment-access-status",
          label: ENVIRONMENT_ACCESS_LABELS[state.environmentAccessStatus],
          disabled: true,
        },
      ]
    : [];
}

/** Jones Workstreams: keeps a thread visible in the sidebar even when its Workstream is collapsed. */
function alwaysShowItems(
  state: {
    readonly isAlwaysShow?: boolean | undefined;
    readonly supports: { readonly alwaysShow?: boolean | undefined };
  },
  resolve: MessageResolver,
  icons?: { readonly on: string; readonly off: string },
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  if (!state.supports.alwaysShow) return [];
  return [
    state.isAlwaysShow
      ? {
          id: "stop-always-show" as const,
          label: resolve(msg("Stop always showing")),
          ...(icons ? { icon: icons.off } : {}),
        }
      : {
          id: "always-show" as const,
          label: resolve(msg("Always show")),
          ...(icons ? { icon: icons.on } : {}),
        },
  ];
}

/** Jones: stops the thread's run and releases its result dependencies. */
function stopThreadItem(
  state: Pick<ThreadActionMenuState, "canOperate">,
  icon?: string,
): ContextMenuItem<ThreadActionMenuId> {
  return {
    id: "stop-thread",
    label: "Stop thread",
    ...(icon ? { icon } : {}),
    // Result dependencies can still need releasing without a live provider session.
    disabled: !state.canOperate,
  };
}

/** Jones: the "Assign thread" (Workstream) and "Move to profile" submenus. */
function assignThreadItems(
  state: Pick<ThreadActionMenuState, "assignmentItems" | "profileItems">,
  icon?: string,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  return [
    ...(state.assignmentItems
      ? [
          {
            id: "assign-thread" as const,
            label: "Assign thread",
            ...(icon ? { icon } : {}),
            children: state.assignmentItems,
          },
        ]
      : []),
    ...(state.profileItems ?? []),
  ];
}

function projectFilterItems(
  state: Pick<ThreadActionMenuState, "projectFilter">,
  resolve: MessageResolver,
  icon?: string,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  return state.projectFilter
    ? [
        {
          id: "filter-by-project",
          label: state.projectFilter.isActive
            ? resolve(msg("Show all projects"))
            : resolve(msg`Filter by ${{ project: state.projectFilter.label }}`),
          ...(icon ? { icon } : {}),
        },
      ]
    : [];
}

/** Thread actions whose keyboard shortcut runs the same action on the open thread. */
export const THREAD_ACTION_SHORTCUTS: Partial<Record<ThreadActionMenuId, KeybindingCommand>> = {
  popout: "thread.popout",
  settle: "thread.settle",
  unsettle: "thread.settle",
  pin: "thread.pin",
  unpin: "thread.pin",
  "regenerate-title": "thread.regenerateTitle",
  "mark-unread": "thread.toggleRead",
};

function withShortcutDetails(
  items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
  shortcutLabel: ThreadActionMenuState["shortcutLabel"],
  shortcutAccelerator: ThreadActionMenuState["shortcutAccelerator"],
  canToggleUnread: boolean,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  if (!shortcutLabel && !shortcutAccelerator) return items;
  return items.map((item) => {
    if (item.id === "mark-unread" && !canToggleUnread) return item;
    const command = THREAD_ACTION_SHORTCUTS[item.id];
    const label = command ? (shortcutLabel?.(command) ?? null) : null;
    const accelerator = command ? (shortcutAccelerator?.(command) ?? null) : null;
    const children = item.children
      ? withShortcutDetails(item.children, shortcutLabel, shortcutAccelerator, canToggleUnread)
      : undefined;
    if (!label && !accelerator && children === undefined) return item;
    return {
      ...item,
      ...(label ? { detail: label } : {}),
      ...(accelerator ? { accelerator } : {}),
      ...(children !== undefined ? { children } : {}),
    };
  });
}

function snoozeChildren(
  presets: ReadonlyArray<SnoozePreset>,
  resolve: MessageResolver,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  return [
    ...presets.map((preset) => ({
      id: `snooze:${preset.id}` as const,
      label: preset.label,
      detail: preset.whenLabel,
    })),
    {
      id: "snooze:custom" as const,
      label: resolve(msg("Custom…")),
      separatorBefore: presets.length > 0,
    },
  ];
}

/** Thread identifiers first, then workspace details. */
function copyChildren(
  branch: string | null,
  resolve: MessageResolver,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  return [
    { id: "copy-thread-id", label: resolve(msg("Thread ID")), icon: "hash" },
    ...(branch
      ? [
          {
            id: "copy-branch" as const,
            label: resolve(msg({ context: "copy the git branch name" })`Branch`),
            icon: "git-branch",
            separatorBefore: true,
          },
        ]
      : []),
    {
      id: "copy-path",
      label: resolve(msg({ context: "copy the file path" })`Path`),
      icon: "folder",
      separatorBefore: !branch,
    },
  ];
}

/** Joins groups of items with a separator before each group after the first non-empty one. */
export function joinMenuGroups<T extends string>(
  groups: ReadonlyArray<ReadonlyArray<ContextMenuItem<T>>>,
): ReadonlyArray<ContextMenuItem<T>> {
  return groups
    .filter((group) => group.length > 0)
    .flatMap((group, index) =>
      group.map((item, itemIndex) =>
        index > 0 && itemIndex === 0 ? { ...item, separatorBefore: true } : item,
      ),
    );
}

/** A submenu, or its only entry shown directly so a single choice needs no extra step. */
function submenuOrSingle(
  item: ContextMenuItem<ThreadActionMenuId>,
  children: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  if (children.length <= 1) return children;
  return [{ ...item, children }];
}

/** Without the operate scope, disable what needs it. A submenu is disabled when all its entries are. */
function lockForReadOnly(
  items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
  canTriage: boolean,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  return items.map((item) => {
    const locked =
      threadActionRequiresOperate(item.id) && !(canTriage && isThreadTriageAction(item.id));
    if (locked) {
      return {
        ...item,
        disabled: true,
        ...(item.children
          ? { children: item.children.map((child) => ({ ...child, disabled: true })) }
          : {}),
      };
    }
    if (!item.children) return item;
    const children = lockForReadOnly(item.children, canTriage);
    return children.every((child) => child.disabled)
      ? { ...item, disabled: true, children }
      : { ...item, children };
  });
}

function newThreadOnBranchItem(branch: string, resolve: MessageResolver) {
  return {
    id: "new-thread-on-branch" as const,
    label: resolve(msg`New thread on ${{ branch }}`),
  };
}

/** The sidebar row menu uses text only. Project settings and filters live in the project controls. */
export function buildSidebarThreadMenuItems(
  state: SidebarThreadMenuState,
  resolve: MessageResolver = mSource,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  const status: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    ...(state.supports.pinning
      ? [
          state.isPinned
            ? {
                id: "unpin" as const,
                label: resolve(msg({ context: "verb, unpin the thread" })`Unpin`),
              }
            : { id: "pin" as const, label: resolve(msg({ context: "verb, pin the thread" })`Pin`) },
        ]
      : []),
    ...alwaysShowItems(state, resolve),
    ...(state.hasCompletedRun && !state.isRunning
      ? [{ id: "mark-unread" as const, label: resolve(msg("Mark unread")) }]
      : []),
    ...(state.supports.snooze
      ? [
          state.isSnoozed
            ? {
                id: "unsnooze" as const,
                label: resolve(msg({ context: "verb, wake a snoozed thread" })`Wake`),
              }
            : {
                id: "snooze" as const,
                label: resolve(msg({ context: "verb, snooze the thread" })`Snooze`),
                disabled: !state.canSnoozeNow,
                children: snoozeChildren(state.snoozePresets, resolve),
              },
        ]
      : []),
    ...(state.supports.settlement
      ? [
          state.isSettled
            ? {
                id: "unsettle" as const,
                label: resolve(msg({ context: "verb, un-settle the thread" })`Un-settle`),
              }
            : {
                id: "settle" as const,
                label: resolve(msg({ context: "verb, settle the thread" })`Settle`),
              },
        ]
      : []),
  ];
  const organize: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    ...(state.grouped !== undefined
      ? [
          {
            id: "group" as const,
            label: state.grouped ? resolve(msg("Move to group…")) : resolve(msg("Add to group…")),
          },
          ...(state.grouped
            ? [{ id: "ungroup" as const, label: resolve(msg("Remove from group")) }]
            : []),
        ]
      : []),
    ...(state.canMoveWorkspace
      ? [
          {
            id: "move-workspace" as const,
            label: resolve(msg("Move to project…")),
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.canTurnIntoProject
      ? [
          {
            id: "turn-into-project" as const,
            label: resolve(msg("Turn into project")),
            disabled: state.isRunning,
          },
        ]
      : []),
  ];
  const handOff: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    ...(state.canContinueElsewhere
      ? [
          {
            id: "continue-elsewhere" as const,
            label: resolve(msg("Continue on another machine…")),
            // A move waits for nothing: the server refuses one while a turn runs.
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.canShareWithGuest
      ? [{ id: "share-guest" as const, label: resolve(msg("Share with guest…")) }]
      : []),
  ];
  const groupedItems = joinMenuGroups([
    environmentAccessItems(state),
    status,
    [
      ...assignThreadItems(state),
      ...(state.supports.titleRegeneration
        ? [
            {
              id: "regenerate-title" as const,
              label: state.isRegeneratingTitle
                ? resolve(msg("Regenerating…"))
                : resolve(msg("Regenerate title")),
              disabled: state.isRegeneratingTitle,
            },
          ]
        : []),
      {
        id: "rename",
        label: resolve(msg("Rename…")),
        disabled: state.canRename === false,
      },
      ...projectFilterItems(state, resolve),
      ...submenuOrSingle(
        {
          id: "organize",
          label: resolve(msg({ context: "submenu, organize the thread" })`Organize`),
        },
        organize,
      ),
    ],
    [stopThreadItem(state)],
    [
      ...(state.branch ? [newThreadOnBranchItem(state.branch, resolve)] : []),
      ...(state.canPopout
        ? [
            {
              id: "popout" as const,
              label: state.isPoppedOut
                ? resolve(msg("Return to main window"))
                : resolve(msg("Pop out into window")),
            },
          ]
        : []),
      ...submenuOrSingle(
        {
          id: "hand-off",
          label: resolve(msg({ context: "submenu, move or share the thread" })`Hand off`),
        },
        handOff,
      ),
      { id: "copy-thread", label: resolve(msg("Copy link")) },
      {
        id: "copy",
        label: resolve(msg({ context: "submenu of other things to copy" })`Copy other`),
        children: copyChildren(state.branch, resolve).map(({ icon: _icon, ...child }) => child),
      },
    ],
    [
      {
        id: "archive",
        label: resolve(msg({ context: "verb, archive the thread" })`Archive`),
        disabled: state.isRunning,
      },
      {
        id: "delete",
        label: state.confirmsDelete
          ? resolve(msg({ context: "verb, delete the thread" })`Delete…`)
          : resolve(msg({ context: "verb, delete the thread" })`Delete`),
        destructive: true,
      },
    ],
  ]);
  const items = withShortcutDetails(
    groupedItems,
    state.shortcutLabel,
    state.shortcutAccelerator,
    state.canToggleUnread !== false,
  );
  return state.canOperate ? items : lockForReadOnly(items, state.canTriage === true);
}

/**
 * The thread header menu. Jones keeps its recorded order (access status, read and triage state,
 * Workstream assignment, Stop thread, then transfer and edit actions), with upstream's Labs
 * window pop-out beside the gutter pop-outs, thread groups when enabled, and shortcut hints.
 */
export function buildThreadActionMenuItems(
  state: ThreadActionMenuState,
  resolve: MessageResolver = mSource,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  const assignment = assignThreadItems(state, "folder");
  const groupItems =
    state.grouped !== undefined
      ? buildGroupMenuItems({ grouped: state.grouped, groups: state.groups ?? [] }, resolve)
      : [];
  const organizeLead = [...assignment, ...groupItems];
  const menuItems: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    ...environmentAccessItems(state),
    // The way back leads a popped-out thread's menu.
    ...(state.canPopout && state.isPoppedOut
      ? [
          {
            id: "popout" as const,
            label: resolve(msg("Return to main window")),
            icon: "square-arrow-down-left",
          },
        ]
      : []),
    ...(state.hasCompletedRun && !state.isRunning
      ? [{ id: "mark-unread" as const, label: resolve(msg("Mark unread")), icon: "mail-open" }]
      : []),
    ...(state.supports.pinning
      ? [
          state.isPinned
            ? { id: "unpin" as const, label: resolve(msg("Unpin thread")), icon: "pin-off" }
            : { id: "pin" as const, label: resolve(msg("Pin thread")), icon: "pin" },
        ]
      : []),
    ...alwaysShowItems(state, resolve, { on: "eye", off: "eye-off" }),
    ...(state.supports.settlement
      ? [
          state.isSettled
            ? {
                id: "unsettle" as const,
                label: resolve(msg("Un-settle thread")),
                icon: "circle-check",
              }
            : { id: "settle" as const, label: resolve(msg("Settle thread")), icon: "circle-check" },
        ]
      : []),
    ...organizeLead.map((item, index) => (index === 0 ? { ...item, separatorBefore: true } : item)),
    ...(state.supports.titleRegeneration
      ? [
          {
            id: "regenerate-title" as const,
            label: state.isRegeneratingTitle
              ? resolve(msg("Regenerating…"))
              : resolve(msg("Regenerate title")),
            icon: "refresh-cw",
            disabled: state.isRegeneratingTitle,
            separatorBefore: organizeLead.length === 0,
          },
        ]
      : []),
    ...(state.supports.snooze
      ? [
          state.isSnoozed
            ? {
                id: "unsnooze" as const,
                label: resolve(msg("Wake thread")),
                icon: "clock",
                separatorBefore: !state.supports.titleRegeneration && organizeLead.length === 0,
              }
            : {
                id: "snooze" as const,
                label: resolve(msg({ context: "verb, snooze the thread" })`Snooze`),
                icon: "clock",
                disabled: !state.canSnoozeNow,
                separatorBefore: !state.supports.titleRegeneration && organizeLead.length === 0,
                children: snoozeChildren(state.snoozePresets, resolve),
              },
        ]
      : []),
    {
      ...stopThreadItem(state, "square"),
      separatorBefore:
        !state.supports.titleRegeneration && organizeLead.length === 0 && !state.supports.snooze,
    },
    ...(state.branch
      ? [
          {
            id: "new-thread-on-branch" as const,
            label: resolve(msg`New thread on ${{ branch: state.branch }}`),
            icon: "message-square-plus",
            separatorBefore: true,
          },
        ]
      : []),
    ...(state.canShareWithGuest
      ? [{ id: "share-guest" as const, label: resolve(msg("Share with guest")), icon: "user-plus" }]
      : []),
    ...(state.canMoveWorkspace
      ? [
          {
            id: "move-workspace" as const,
            label: resolve(msg("Move to project…")),
            icon: "folder",
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.canContinueElsewhere
      ? [
          {
            id: "continue-elsewhere" as const,
            label: resolve(msg("Continue on another machine…")),
            icon: "monitor-up",
            // A move waits for nothing: the server refuses one while a turn runs.
            disabled: state.isRunning,
          },
        ]
      : []),
    {
      id: "rename",
      label: resolve(msg("Rename thread")),
      icon: "pencil",
      disabled: state.canRename === false,
      separatorBefore: !state.branch,
    },
    ...projectFilterItems(state, resolve, "folder-tree"),
    ...(state.canTurnIntoProject
      ? [
          {
            id: "turn-into-project" as const,
            label: resolve(msg("Turn into project")),
            icon: "folder-plus",
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.supports.autoSettleOptOut
      ? [
          {
            id: "auto-settle" as const,
            label: resolve(msg("Auto-settle behavior")),
            icon: "timer",
            children: [
              {
                id: "auto-settle:enabled" as const,
                label: resolve(msg("Follow settings")),
                checked: state.autoSettleEnabled,
              },
              {
                id: "auto-settle:disabled" as const,
                label: resolve(msg({ context: "auto-settle never" })`Never`),
                checked: !state.autoSettleEnabled,
              },
            ],
          },
        ]
      : []),
    ...(state.canFind
      ? [{ id: "find" as const, label: resolve(msg("Find in thread")), icon: "text-search" }]
      : []),
    // Labs OS-window pop-out. Jones's gutter pop-outs ("Open in Left/Right Gutter") follow it.
    ...(state.canPopout && !state.isPoppedOut
      ? [
          {
            id: "popout" as const,
            label: resolve(msg("Pop out into window")),
            icon: "square-arrow-out-up-right",
          },
        ]
      : []),
    {
      id: "copy-thread",
      label: resolve(msg("Copy link")),
      icon: "message-square",
      separatorBefore: true,
    },
    {
      id: "copy",
      label: resolve(msg({ context: "submenu of other things to copy" })`Copy other`),
      icon: "copy",
      children: copyChildren(state.branch, resolve),
    },
    { id: "project-settings", label: resolve(msg("Project settings")), icon: "settings" },
    {
      id: "archive",
      label: resolve(msg("Archive thread")),
      icon: "archive",
      disabled: state.isRunning,
      separatorBefore: true,
    },
    {
      id: "delete",
      label: resolve(msg({ context: "verb, delete the thread" })`Delete`),
      destructive: true,
      icon: "trash",
    },
  ];
  const items = withShortcutDetails(
    menuItems,
    state.shortcutLabel,
    state.shortcutAccelerator,
    state.canToggleUnread !== false,
  );
  return state.canOperate ? items : lockForReadOnly(items, state.canTriage === true);
}
