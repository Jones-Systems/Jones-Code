import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId, type ContextMenuItem } from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { setActiveFocusArrangement } from "../focusMode/focusModeSession";
import { usePopoutSlotStore } from "./popoutSlotStore";
import {
  isThreadPopoutMenuId,
  POPOUT_LEFT_MENU_ID,
  POPOUT_RIGHT_MENU_ID,
  runThreadPopoutMenuAction,
  showThreadContextMenu,
  withThreadPopoutMenu,
} from "./popoutThreadMenu";
import { threadSlot } from "./popoutSlots";

const env = EnvironmentId.make("environment-local");
const a = scopeThreadRef(env, ThreadId.make("thread-a"));
const b = scopeThreadRef(env, ThreadId.make("thread-b"));

const baseItems: ReadonlyArray<ContextMenuItem> = [
  { id: "rename", label: "Rename thread" },
  { id: "copy", label: "Copy", separatorBefore: true },
  { id: "archive", label: "Archive thread" },
];

beforeEach(() => {
  usePopoutSlotStore.setState({ left: null, right: null });
  setActiveFocusArrangement(null);
});

describe("withThreadPopoutMenu", () => {
  it("offers both gutters, set apart, just before Copy", () => {
    const items = withThreadPopoutMenu(baseItems, a);
    expect(items.map((item) => item.id)).toEqual([
      "rename",
      POPOUT_LEFT_MENU_ID,
      POPOUT_RIGHT_MENU_ID,
      "copy",
      "archive",
    ]);
    expect(items.find((item) => item.id === POPOUT_LEFT_MENU_ID)).toMatchObject({
      label: "Open in Left Gutter",
      separatorBefore: true,
    });
    expect(items.find((item) => item.id === POPOUT_RIGHT_MENU_ID)).toMatchObject({
      label: "Open in Right Gutter",
    });
    expect(items.find((item) => item.id === POPOUT_RIGHT_MENU_ID)?.separatorBefore).toBeUndefined();
  });

  it("appends the gutters to a menu with no Copy", () => {
    expect(
      withThreadPopoutMenu([{ id: "rename", label: "Rename thread" }], a).map((item) => item.id),
    ).toEqual(["rename", POPOUT_LEFT_MENU_ID, POPOUT_RIGHT_MENU_ID]);
  });

  it("offers to close the gutter that already holds this thread", () => {
    usePopoutSlotStore.getState().openThreadInSlot("right", a);
    const items = withThreadPopoutMenu(baseItems, a);
    expect(items.find((item) => item.id === POPOUT_LEFT_MENU_ID)?.label).toBe(
      "Open in Left Gutter",
    );
    expect(items.find((item) => item.id === POPOUT_RIGHT_MENU_ID)?.label).toBe(
      "Close from Right Gutter",
    );
  });

  it("leaves another thread's gutter as an offer to replace it", () => {
    usePopoutSlotStore.getState().openThreadInSlot("left", b);
    expect(
      withThreadPopoutMenu(baseItems, a).find((item) => item.id === POPOUT_LEFT_MENU_ID)?.label,
    ).toBe("Open in Left Gutter");
  });

  it("never disables a gutter action, since it only changes what this device shows", () => {
    for (const item of withThreadPopoutMenu(baseItems, a)) {
      if (isThreadPopoutMenuId(item.id)) expect(item.disabled).toBeUndefined();
    }
  });

  it("places gutter actions directly below Stop thread in the sidebar section without a duplicate separator", () => {
    const sidebarItems: ReadonlyArray<ContextMenuItem> = [
      { id: "move-workspace", label: "Move to project…" },
      { id: "stop-thread", label: "Stop thread", separatorBefore: true },
      { id: "copy", label: "Copy", separatorBefore: true },
      { id: "archive", label: "Archive", separatorBefore: true },
    ];
    const items = withThreadPopoutMenu(sidebarItems, a);
    expect(items.map((item) => [item.id, Boolean(item.separatorBefore)])).toEqual([
      ["move-workspace", false],
      ["stop-thread", true],
      [POPOUT_LEFT_MENU_ID, false],
      [POPOUT_RIGHT_MENU_ID, false],
      ["copy", true],
      ["archive", true],
    ]);
  });

  it("offers only the right gutter when left-aligned Focus Mode is active", () => {
    setActiveFocusArrangement("left-aligned");
    const items = withThreadPopoutMenu(baseItems, a);
    expect(items.map((item) => item.id)).toEqual([
      "rename",
      POPOUT_RIGHT_MENU_ID,
      "copy",
      "archive",
    ]);
    expect(items.find((item) => item.id === POPOUT_RIGHT_MENU_ID)).toMatchObject({
      label: "Open in Right Gutter",
      separatorBefore: true,
    });
  });
});

describe("runThreadPopoutMenuAction", () => {
  it("opens the thread in the chosen gutter", () => {
    runThreadPopoutMenuAction(a, POPOUT_LEFT_MENU_ID);
    expect(usePopoutSlotStore.getState()).toMatchObject({ left: threadSlot(a), right: null });
  });

  it("closes the gutter when the thread is already there", () => {
    runThreadPopoutMenuAction(a, POPOUT_RIGHT_MENU_ID);
    runThreadPopoutMenuAction(a, POPOUT_RIGHT_MENU_ID);
    expect(usePopoutSlotStore.getState()).toMatchObject({ left: null, right: null });
  });

  it("moves the thread when it is in the other gutter", () => {
    runThreadPopoutMenuAction(a, POPOUT_RIGHT_MENU_ID);
    runThreadPopoutMenuAction(a, POPOUT_LEFT_MENU_ID);
    expect(usePopoutSlotStore.getState()).toMatchObject({ left: threadSlot(a), right: null });
  });
});

describe("showThreadContextMenu", () => {
  it("shows the menu with the gutter actions and returns the choice", async () => {
    let shown: ReadonlyArray<ContextMenuItem> = [];
    const contextMenu = {
      show: async <U extends string>(items: readonly ContextMenuItem<U>[]) => {
        shown = items;
        return POPOUT_LEFT_MENU_ID as U | null;
      },
    };
    const choice = await showThreadContextMenu(contextMenu, a, baseItems, { x: 1, y: 2 }, "mouse");
    expect(choice).toBe(POPOUT_LEFT_MENU_ID);
    expect(shown.map((item) => item.id)).toContain(POPOUT_RIGHT_MENU_ID);
  });
});

describe("isThreadPopoutMenuId", () => {
  it("recognises only the gutter ids", () => {
    expect(isThreadPopoutMenuId(POPOUT_LEFT_MENU_ID)).toBe(true);
    expect(isThreadPopoutMenuId(POPOUT_RIGHT_MENU_ID)).toBe(true);
    expect(isThreadPopoutMenuId("copy")).toBe(false);
    expect(isThreadPopoutMenuId("jones:undo-settle")).toBe(false);
  });
});
