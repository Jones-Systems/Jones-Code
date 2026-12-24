import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useThreadPopoutStore, type ThreadPopout } from "../../threadPopoutStore";
import { setActiveFocusArrangement } from "../focusMode/focusModeSession";
import {
  createFocusGutterPopoutBridge,
  reclaimPopoutForActiveGutter,
  type FocusGutterPopoutBridgeDeps,
} from "./focusGutterPopoutBridge";
import { usePopoutSlotStore } from "./popoutSlotStore";
import {
  isThreadPopoutMenuId,
  POPOUT_LEFT_MENU_ID,
  POPOUT_RIGHT_MENU_ID,
  runThreadPopoutMenuAction,
  showThreadContextMenu,
  withThreadPopoutMenu,
} from "./popoutThreadMenu";
import {
  closePopoutSlot,
  EMPTY_POPOUT_SLOTS,
  openThreadInSlot,
  openWorkstreamInSlot,
  threadSlot,
  workstreamSlot,
  type PopoutSlotName,
  type PopoutSlots,
} from "./popoutSlots";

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

const ref = (id: string) => scopeThreadRef(env, ThreadId.make(id));

interface FakeBridgeHarness {
  readonly deps: FocusGutterPopoutBridgeDeps;
  readonly openCalls: Array<ScopedThreadRef>;
  readonly closeCalls: Array<ScopedThreadRef>;
  readonly failures: Array<unknown>;
  getSlots: () => PopoutSlots;
  setSlots: (slots: PopoutSlots) => void;
  addPopout: (threadRef: ScopedThreadRef) => void;
  removePopout: (threadRef: ScopedThreadRef) => void;
  hasPopout: (threadRef: ScopedThreadRef) => boolean;
}

function makeBridgeHarness(options?: {
  readonly supported?: boolean;
  readonly initialSlots?: PopoutSlots;
  readonly openPopout?: (
    threadRef: ScopedThreadRef,
    controls: {
      readonly addPopout: (ref: ScopedThreadRef) => void;
      readonly removePopout: (ref: ScopedThreadRef) => void;
    },
  ) => Promise<boolean>;
}): FakeBridgeHarness {
  let slots: PopoutSlots = options?.initialSlots ?? EMPTY_POPOUT_SLOTS;
  const openKeys = new Set<string>();
  const listeners = new Set<() => void>();
  const openCalls: Array<ScopedThreadRef> = [];
  const closeCalls: Array<ScopedThreadRef> = [];
  const failures: Array<unknown> = [];

  const notify = () => {
    for (const listener of listeners) listener();
  };
  const addPopout = (threadRef: ScopedThreadRef) => {
    openKeys.add(scopedThreadKey(threadRef));
    notify();
  };
  const removePopout = (threadRef: ScopedThreadRef) => {
    if (openKeys.delete(scopedThreadKey(threadRef))) notify();
  };

  const deps: FocusGutterPopoutBridgeDeps = {
    supported: options?.supported ?? true,
    getSlots: () => slots,
    closeSlot: (slot: PopoutSlotName) => {
      slots = closePopoutSlot(slots, slot);
    },
    isPoppedOut: (threadRef) => openKeys.has(scopedThreadKey(threadRef)),
    openPopout: async (threadRef) => {
      openCalls.push(threadRef);
      if (options?.openPopout) {
        return options.openPopout(threadRef, { addPopout, removePopout });
      }
      addPopout(threadRef);
      return true;
    },
    closePopout: (threadRef) => {
      closeCalls.push(threadRef);
      removePopout(threadRef);
    },
    subscribePopouts: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onOpenFailure: (error) => {
      failures.push(error ?? "failed");
    },
  };

  return {
    deps,
    openCalls,
    closeCalls,
    failures,
    getSlots: () => slots,
    setSlots: (next) => {
      slots = next;
    },
    addPopout,
    removePopout,
    hasPopout: (threadRef) => openKeys.has(scopedThreadKey(threadRef)),
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("createFocusGutterPopoutBridge", () => {
  it("does not pop open desktop windows on cold mount outside Focus Mode", async () => {
    const h = makeBridgeHarness({
      initialSlots: { left: threadSlot(a), right: threadSlot(b) },
    });
    const bridge = createFocusGutterPopoutBridge(h.deps);

    bridge.syncFocusState({ active: false, arrangement: null, mainThreadRef: ref("main") });
    await flushMicrotasks();

    expect(h.openCalls).toEqual([]);
    expect(h.getSlots()).toEqual({ left: threadSlot(a), right: threadSlot(b) });
    bridge.dispose();
  });

  it("pops out left and right gutters when leaving Focus Mode and returns them to gutters on re-entry", async () => {
    const main = ref("thread-main");
    const h = makeBridgeHarness({
      initialSlots: { left: threadSlot(a), right: threadSlot(b) },
    });
    const bridge = createFocusGutterPopoutBridge(h.deps);

    bridge.syncFocusState({ active: true, arrangement: "centered", mainThreadRef: main });
    bridge.syncFocusState({ active: false, arrangement: null, mainThreadRef: main });
    await flushMicrotasks();

    expect(h.openCalls).toEqual([a, b]);
    expect(h.hasPopout(a)).toBe(true);
    expect(h.hasPopout(b)).toBe(true);
    expect(h.getSlots()).toEqual({ left: threadSlot(a), right: threadSlot(b) });

    bridge.syncFocusState({ active: true, arrangement: "centered", mainThreadRef: main });
    await flushMicrotasks();

    expect(h.closeCalls).toEqual([a, b]);
    expect(h.hasPopout(a)).toBe(false);
    expect(h.hasPopout(b)).toBe(false);
    expect(h.getSlots()).toEqual({ left: threadSlot(a), right: threadSlot(b) });
    bridge.dispose();
  });

  it("only detaches the right gutter when leaving left-aligned Focus Mode and re-docks left when centered returns", async () => {
    const main = ref("thread-main");
    const h = makeBridgeHarness({
      initialSlots: { left: threadSlot(a), right: threadSlot(b) },
    });
    const bridge = createFocusGutterPopoutBridge(h.deps);

    bridge.syncFocusState({ active: true, arrangement: "left-aligned", mainThreadRef: main });
    bridge.syncFocusState({ active: false, arrangement: null, mainThreadRef: main });
    await flushMicrotasks();

    expect(h.openCalls).toEqual([b]);
    expect(h.hasPopout(a)).toBe(false);
    expect(h.hasPopout(b)).toBe(true);

    bridge.syncFocusState({ active: true, arrangement: "centered", mainThreadRef: main });
    bridge.syncFocusState({ active: false, arrangement: null, mainThreadRef: main });
    await flushMicrotasks();

    expect(h.hasPopout(a)).toBe(true);
    expect(h.hasPopout(b)).toBe(true);

    bridge.syncFocusState({ active: true, arrangement: "left-aligned", mainThreadRef: main });
    expect(h.hasPopout(b)).toBe(false);
    expect(h.hasPopout(a)).toBe(true);

    bridge.syncFocusState({ active: true, arrangement: "centered", mainThreadRef: main });
    expect(h.hasPopout(a)).toBe(false);
    expect(h.getSlots()).toEqual({ left: threadSlot(a), right: threadSlot(b) });
    bridge.dispose();
  });

  it("skips parked main-view threads, Workstream gutters, and already-popped-out threads on exit", async () => {
    const main = ref("thread-main");
    const manual = ref("thread-manual");
    const h = makeBridgeHarness({
      initialSlots: openWorkstreamInSlot(
        openThreadInSlot(EMPTY_POPOUT_SLOTS, "left", main),
        "right",
        "ws-1",
      ),
    });
    const bridge = createFocusGutterPopoutBridge(h.deps);

    bridge.syncFocusState({ active: true, arrangement: "centered", mainThreadRef: main });
    bridge.syncFocusState({ active: false, arrangement: null, mainThreadRef: main });
    await flushMicrotasks();

    expect(h.openCalls).toEqual([]);
    expect(h.getSlots()).toEqual({ left: threadSlot(main), right: workstreamSlot("ws-1") });

    h.setSlots({ left: threadSlot(manual), right: null });
    h.addPopout(manual);
    bridge.syncFocusState({ active: true, arrangement: "centered", mainThreadRef: main });
    bridge.syncFocusState({ active: false, arrangement: null, mainThreadRef: main });
    await flushMicrotasks();
    expect(h.openCalls).toEqual([]);

    bridge.syncFocusState({ active: true, arrangement: "centered", mainThreadRef: main });
    expect(h.closeCalls).toEqual([]);
    expect(h.hasPopout(manual)).toBe(true);
    bridge.dispose();
  });

  it("clears a gutter slot when the user closes its detached pop-out window outside Focus Mode", async () => {
    const main = ref("thread-main");
    const h = makeBridgeHarness({
      initialSlots: { left: threadSlot(a), right: threadSlot(b) },
    });
    const bridge = createFocusGutterPopoutBridge(h.deps);

    bridge.syncFocusState({ active: true, arrangement: "centered", mainThreadRef: main });
    bridge.syncFocusState({ active: false, arrangement: null, mainThreadRef: main });
    await flushMicrotasks();

    h.removePopout(a);
    expect(h.getSlots()).toEqual({ left: null, right: threadSlot(b) });

    bridge.syncFocusState({ active: true, arrangement: "centered", mainThreadRef: main });
    expect(h.closeCalls).toEqual([b]);
    expect(h.getSlots()).toEqual({ left: null, right: threadSlot(b) });
    bridge.dispose();
  });

  it("clears the gutter slot if the user closes the popup before it finishes loading", async () => {
    const main = ref("thread-main");
    const h = makeBridgeHarness({
      initialSlots: { left: threadSlot(a), right: null },
      openPopout: async () => true,
    });
    const bridge = createFocusGutterPopoutBridge(h.deps);

    bridge.syncFocusState({ active: true, arrangement: "centered", mainThreadRef: main });
    bridge.syncFocusState({ active: false, arrangement: null, mainThreadRef: main });
    await flushMicrotasks();

    expect(h.getSlots()).toEqual({ left: null, right: null });
    expect(h.failures).toEqual([]);
    bridge.dispose();
  });

  it("preserves the gutter slot and reports failure when opening the desktop pop-out fails", async () => {
    const main = ref("thread-main");
    const h = makeBridgeHarness({
      initialSlots: { left: threadSlot(a), right: null },
      openPopout: async () => false,
    });
    const bridge = createFocusGutterPopoutBridge(h.deps);

    bridge.syncFocusState({ active: true, arrangement: "centered", mainThreadRef: main });
    bridge.syncFocusState({ active: false, arrangement: null, mainThreadRef: main });
    await flushMicrotasks();

    expect(h.getSlots()).toEqual({ left: threadSlot(a), right: null });
    expect(h.failures).toHaveLength(1);
    bridge.dispose();
  });

  it("closes a late-resolving pop-out if Focus Mode re-enters before openPopout finishes", async () => {
    const main = ref("thread-main");
    const pending: { resolve?: () => void } = {};
    const h = makeBridgeHarness({
      initialSlots: { left: threadSlot(a), right: null },
      openPopout: (threadRef, controls) =>
        new Promise<boolean>((resolve) => {
          pending.resolve = () => {
            controls.addPopout(threadRef);
            resolve(true);
          };
        }),
    });
    const bridge = createFocusGutterPopoutBridge(h.deps);

    bridge.syncFocusState({ active: true, arrangement: "centered", mainThreadRef: main });
    bridge.syncFocusState({ active: false, arrangement: null, mainThreadRef: main });
    bridge.syncFocusState({ active: true, arrangement: "centered", mainThreadRef: main });

    pending.resolve?.();
    await flushMicrotasks();

    expect(h.hasPopout(a)).toBe(false);
    expect(h.getSlots()).toEqual({ left: threadSlot(a), right: null });
    bridge.dispose();
  });

  it("preserves persisted gutter slots when disposed during app unmount or reload", async () => {
    const main = ref("thread-main");
    const h = makeBridgeHarness({
      initialSlots: { left: threadSlot(a), right: null },
    });
    const bridge = createFocusGutterPopoutBridge(h.deps);

    bridge.syncFocusState({ active: true, arrangement: "centered", mainThreadRef: main });
    bridge.syncFocusState({ active: false, arrangement: null, mainThreadRef: main });
    await flushMicrotasks();

    bridge.dispose();
    h.removePopout(a);
    expect(h.getSlots()).toEqual({ left: threadSlot(a), right: null });
  });

  it("does nothing on non-desktop clients where thread pop-outs are unsupported", async () => {
    const main = ref("thread-main");
    const h = makeBridgeHarness({
      supported: false,
      initialSlots: { left: threadSlot(a), right: null },
    });
    const bridge = createFocusGutterPopoutBridge(h.deps);

    bridge.syncFocusState({ active: true, arrangement: "centered", mainThreadRef: main });
    bridge.syncFocusState({ active: false, arrangement: null, mainThreadRef: main });
    await flushMicrotasks();

    expect(h.openCalls).toEqual([]);
    expect(h.getSlots()).toEqual({ left: threadSlot(a), right: null });
    bridge.dispose();
  });
});

describe("reclaimPopoutForActiveGutter", () => {
  afterEach(() => {
    setActiveFocusArrangement(null);
    useThreadPopoutStore.setState({ popouts: [], citations: {}, workingKey: null });
  });

  function installFakePopout(threadRef: ScopedThreadRef) {
    const close = vi.fn();
    const stopMirroringStyles = vi.fn();
    const popout = {
      key: scopedThreadKey(threadRef),
      name: `t3-thread-popout:test:${threadRef.threadId}`,
      threadRef,
      window: { close } as unknown as Window,
      chat: {} as HTMLElement,
      popups: {} as HTMLElement,
      ChatView: (() => null) as unknown as ThreadPopout["ChatView"],
      stopMirroringStyles,
    } satisfies ThreadPopout;
    useThreadPopoutStore.setState({ popouts: [popout], citations: {}, workingKey: null });
    return { close, stopMirroringStyles };
  }

  it("closes an open pop-out window when placing its thread into a visible active gutter", () => {
    const { close } = installFakePopout(a);
    setActiveFocusArrangement("centered");

    reclaimPopoutForActiveGutter("left", a);

    expect(close).toHaveBeenCalledTimes(1);
    expect(useThreadPopoutStore.getState().popouts).toEqual([]);
  });

  it("leaves the pop-out window open when Focus Mode is inactive or the target gutter is hidden", () => {
    const { close } = installFakePopout(a);

    setActiveFocusArrangement(null);
    reclaimPopoutForActiveGutter("left", a);
    expect(close).not.toHaveBeenCalled();

    setActiveFocusArrangement("left-aligned");
    reclaimPopoutForActiveGutter("left", a);
    expect(close).not.toHaveBeenCalled();

    reclaimPopoutForActiveGutter("right", a);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
