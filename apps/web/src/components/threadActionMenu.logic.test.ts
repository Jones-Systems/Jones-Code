import { describe, expect, it } from "vite-plus/test";

import type { ContextMenuItem } from "@t3tools/contracts/ipc";

import {
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each(["checking", "check_failed", "signed_out", "scope_missing"] as const)(
    "explains disabled environment access (%s) without changing authorized menus",
    (environmentAccessStatus) => {
      const denied = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        environmentAccessStatus,
      });
      expect(denied[0]).toMatchObject({ id: "environment-access-status", disabled: true });
      expect(denied[0]?.label).toBeTruthy();
      expect(denied.find((item) => item.id === "rename")?.disabled).toBe(true);
      expect(denied.find((item) => item.id === "copy")?.disabled).not.toBe(true);
      expect(buildThreadActionMenuItems({ ...baseState, environmentAccessStatus })).toEqual(
        buildThreadActionMenuItems(baseState),
      );
    },
  );
  it.each([false, true])(
    "puts assignment first in the action section above title regeneration with read-only gating (snoozed: %s)",
    (isSnoozed) => {
      const assignmentItems = [
        { id: "assign-workstream:group:alpha" as const, label: "alpha" },
        { id: "assign-workstream:remove" as const, label: "Unassigned (remove primary)" },
      ];
      for (const canOperate of [true, false]) {
        const items = buildThreadActionMenuItems({
          ...baseState,
          isSnoozed,
          canOperate,
          assignmentItems,
        });
        const regenerate = items.findIndex((item) => item.id === "regenerate-title");
        expect(items[regenerate - 1]).toMatchObject({
          id: "assign-thread",
          label: "Assign thread",
        });
        expect(items[regenerate - 1]?.children).toEqual(
          canOperate
            ? assignmentItems
            : assignmentItems.map((item) => ({ ...item, disabled: true })),
        );
      }
    },
  );

  it("keeps title and sidebar items identical except Find below auto-settle", () => {
    const sidebar = buildThreadActionMenuItems(baseState);
    const title = buildThreadActionMenuItems({ ...baseState, canFind: true });
    expect(title.filter((item) => item.id !== "find")).toEqual(sidebar);
    const autoSettle = title.findIndex((item) => item.id === "auto-settle");
    expect(title[autoSettle + 1]?.id).toBe("find");
  });

  it("places Stop after snooze and keeps it reachable without session details", () => {
    const items = buildThreadActionMenuItems(baseState);
    expect(items[items.findIndex((item) => item.id === "snooze") + 1]).toMatchObject({
      id: "stop-thread",
      label: "Stop thread",
      icon: "square",
      disabled: false,
    });
    expect(
      buildThreadActionMenuItems(baseState).find((item) => item.id === "stop-thread"),
    ).toMatchObject({ disabled: false });
    expect(
      buildThreadActionMenuItems({
        ...baseState,
        isPinned: true,
        isSettled: true,
      }).find((item) => item.id === "stop-thread"),
    ).toMatchObject({ disabled: false });
  });
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        canTriage: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "regenerate-title",
            "unsnooze",
            "stop-thread",
            "rename",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "regenerate-title",
            "snooze",
            "stop-thread",
            "rename",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it.each([false, true])(
    "allows offline triage without a live operate grant (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        canTriage: true,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const enabled = items.filter((item) => !item.disabled).map((item) => item.id);
      expect(enabled).toEqual(
        expect.arrayContaining(reversed ? ["unsettle", "unsnooze"] : ["settle", "snooze"]),
      );
      expect(enabled).not.toContain(reversed ? "unpin" : "pin");
      expect(enabled).not.toContain("delete");
      if (!reversed) {
        const snooze = items.find((item) => item.id === "snooze");
        expect(snooze?.children?.filter((item) => !item.disabled).map((item) => item.id)).toEqual([
          "snooze:hour",
          "snooze:custom",
        ]);
      }
    },
  );

  it("disables archive and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });

  it("attaches shortcut accelerators without marking snooze presets as shortcuts", () => {
    const labels: Record<string, string> = {
      "thread.pin": "⇧⌘P",
      "thread.settle": "⇧⌘S",
    };
    const accelerators: Record<string, string> = {
      "thread.pin": "Shift+Command+P",
      "thread.settle": "Shift+Command+S",
    };
    const items = buildThreadActionMenuItems({
      ...baseState,
      shortcutLabel: (command) => labels[command] ?? null,
      shortcutAccelerator: (command) => accelerators[command] ?? null,
    });
    expect(items.find((item) => item.id === "pin")).toMatchObject({
      label: "Pin thread",
      detail: "⇧⌘P",
      accelerator: "Shift+Command+P",
    });
    expect(items.find((item) => item.id === "settle")).toMatchObject({
      label: "Settle thread",
      detail: "⇧⌘S",
      accelerator: "Shift+Command+S",
    });
    const snoozePreset = items.find((item) => item.id === "snooze")?.children?.[0];
    expect(snoozePreset).toMatchObject({
      id: "snooze:hour",
      label: "In 1 hour",
      detail: "3:00 PM",
    });
    expect(snoozePreset?.accelerator).toBeUndefined();
  });
});

describe("buildSidebarThreadMenuItems", () => {
  it("keeps guest sharing, copying and triage open to read-only clients", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: true,
      grouped: false,
      branch: "main",
      canShareWithGuest: true,
      canContinueElsewhere: true,
      canMoveWorkspace: true,
      confirmsDelete: true,
    });
    const disabled = (list: ReadonlyArray<ContextMenuItem>): string[] =>
      list.flatMap((item) => [
        ...(item.disabled ? [item.id] : []),
        ...disabled(item.children ?? []),
      ]);
    expect(disabled(items)).toEqual([
      "pin",
      "regenerate-title",
      "rename",
      "organize",
      "group",
      "move-workspace",
      "stop-thread",
      "continue-elsewhere",
      "archive",
      "delete",
    ]);
  });

  it("orders sidebar sections as Pin/Always show/Mark unread/Snooze/Settle, Assign/Regenerate/Rename/Filter/Move, Stop, Copy, Archive/Delete", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      isAlwaysShow: false,
      supports: { ...baseState.supports, alwaysShow: true },
      assignmentItems: [{ id: "assign-workstream:group:alpha", label: "Alpha" }],
      projectFilter: { label: "Codex-V3", isActive: false },
      canMoveWorkspace: true,
      confirmsDelete: true,
    });
    expect(items.map((item) => [item.id, Boolean(item.separatorBefore)])).toEqual([
      ["pin", false],
      ["always-show", false],
      ["mark-unread", false],
      ["snooze", false],
      ["settle", false],
      ["assign-thread", true],
      ["regenerate-title", false],
      ["rename", false],
      ["filter-by-project", false],
      ["move-workspace", false],
      ["stop-thread", true],
      ["copy-thread", true],
      ["copy", false],
      ["archive", true],
      ["delete", false],
    ]);

    const activeItems = buildSidebarThreadMenuItems({
      ...baseState,
      isPinned: true,
      isAlwaysShow: true,
      isSnoozed: true,
      isSettled: true,
      supports: { ...baseState.supports, alwaysShow: true },
      confirmsDelete: false,
    });
    expect(activeItems.slice(0, 5).map((item) => [item.id, item.label])).toEqual([
      ["unpin", "Unpin"],
      ["stop-always-show", "Stop always showing"],
      ["mark-unread", "Mark unread"],
      ["unsnooze", "Wake"],
      ["unsettle", "Un-settle"],
    ]);
  });
});
