import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { useThreadPopoutStore, type ThreadPopout } from "../../threadPopoutStore";
import { setActiveFocusArrangement } from "../focusMode/focusModeSession";
import {
  createFocusGutterPopoutBridge,
  reclaimPopoutForActiveGutter,
  type FocusGutterPopoutBridgeDeps,
} from "./focusGutterPopoutBridge";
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

const ENV = EnvironmentId.make("environment-local");
const ref = (id: string) => scopeThreadRef(ENV, ThreadId.make(id));

interface FakeHarness {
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

function makeHarness(options?: {
  readonly supported?: boolean;
  readonly initialSlots?: PopoutSlots;
  readonly openPopout?: (
    threadRef: ScopedThreadRef,
    controls: {
      readonly addPopout: (ref: ScopedThreadRef) => void;
      readonly removePopout: (ref: ScopedThreadRef) => void;
    },
  ) => Promise<boolean>;
}): FakeHarness {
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
    const a = ref("thread-a");
    const b = ref("thread-b");
    const h = makeHarness({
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
    const a = ref("thread-a");
    const b = ref("thread-b");
    const main = ref("thread-main");
    const h = makeHarness({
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

    // Re-entering Focus Mode closes both detached windows and leaves the slots intact.
    bridge.syncFocusState({ active: true, arrangement: "centered", mainThreadRef: main });
    await flushMicrotasks();

    expect(h.closeCalls).toEqual([a, b]);
    expect(h.hasPopout(a)).toBe(false);
    expect(h.hasPopout(b)).toBe(false);
    expect(h.getSlots()).toEqual({ left: threadSlot(a), right: threadSlot(b) });
    bridge.dispose();
  });

  it("only detaches the right gutter when leaving left-aligned Focus Mode and re-docks left when centered returns", async () => {
    const a = ref("thread-a");
    const b = ref("thread-b");
    const main = ref("thread-main");
    const h = makeHarness({
      initialSlots: { left: threadSlot(a), right: threadSlot(b) },
    });
    const bridge = createFocusGutterPopoutBridge(h.deps);

    // Leave left-aligned: only right pops out.
    bridge.syncFocusState({ active: true, arrangement: "left-aligned", mainThreadRef: main });
    bridge.syncFocusState({ active: false, arrangement: null, mainThreadRef: main });
    await flushMicrotasks();

    expect(h.openCalls).toEqual([b]);
    expect(h.hasPopout(a)).toBe(false);
    expect(h.hasPopout(b)).toBe(true);

    // Re-enter centered (reclaims right), then leave centered (detaches both).
    bridge.syncFocusState({ active: true, arrangement: "centered", mainThreadRef: main });
    bridge.syncFocusState({ active: false, arrangement: null, mainThreadRef: main });
    await flushMicrotasks();

    expect(h.hasPopout(a)).toBe(true);
    expect(h.hasPopout(b)).toBe(true);

    // Re-enter left-aligned: right reclaims, left stays popped out until centered returns.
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
    const h = makeHarness({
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

    // A thread that was already manually popped out before leaving Focus Mode is left untouched.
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
    const a = ref("thread-a");
    const b = ref("thread-b");
    const main = ref("thread-main");
    const h = makeHarness({
      initialSlots: { left: threadSlot(a), right: threadSlot(b) },
    });
    const bridge = createFocusGutterPopoutBridge(h.deps);

    bridge.syncFocusState({ active: true, arrangement: "centered", mainThreadRef: main });
    bridge.syncFocusState({ active: false, arrangement: null, mainThreadRef: main });
    await flushMicrotasks();

    // User closes thread-a's pop-out window while outside Focus Mode.
    h.removePopout(a);
    expect(h.getSlots()).toEqual({ left: null, right: threadSlot(b) });

    // Re-entering Focus Mode reclaims only thread-b.
    bridge.syncFocusState({ active: true, arrangement: "centered", mainThreadRef: main });
    expect(h.closeCalls).toEqual([b]);
    expect(h.getSlots()).toEqual({ left: null, right: threadSlot(b) });
    bridge.dispose();
  });

  it("clears the gutter slot if the user closes the popup before it finishes loading", async () => {
    const a = ref("thread-a");
    const main = ref("thread-main");
    const h = makeHarness({
      initialSlots: { left: threadSlot(a), right: null },
      // Simulates threadPopoutStore returning true when the blank window closed during load.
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
    const a = ref("thread-a");
    const main = ref("thread-main");
    const h = makeHarness({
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
    const a = ref("thread-a");
    const main = ref("thread-main");
    const pending: { resolve?: () => void } = {};
    const h = makeHarness({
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
    // User immediately re-enters Focus Mode while the popup window is still opening.
    bridge.syncFocusState({ active: true, arrangement: "centered", mainThreadRef: main });

    pending.resolve?.();
    await flushMicrotasks();

    expect(h.hasPopout(a)).toBe(false);
    expect(h.getSlots()).toEqual({ left: threadSlot(a), right: null });
    bridge.dispose();
  });

  it("preserves persisted gutter slots when disposed during app unmount or reload", async () => {
    const a = ref("thread-a");
    const main = ref("thread-main");
    const h = makeHarness({
      initialSlots: { left: threadSlot(a), right: null },
    });
    const bridge = createFocusGutterPopoutBridge(h.deps);

    bridge.syncFocusState({ active: true, arrangement: "centered", mainThreadRef: main });
    bridge.syncFocusState({ active: false, arrangement: null, mainThreadRef: main });
    await flushMicrotasks();

    bridge.dispose();
    // ThreadPopoutHost unmount closes all child windows after FocusShell tears down.
    h.removePopout(a);
    expect(h.getSlots()).toEqual({ left: threadSlot(a), right: null });
  });

  it("does nothing on non-desktop clients where thread pop-outs are unsupported", async () => {
    const a = ref("thread-a");
    const main = ref("thread-main");
    const h = makeHarness({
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
    const a = ref("thread-a");
    const { close } = installFakePopout(a);
    setActiveFocusArrangement("centered");

    reclaimPopoutForActiveGutter("left", a);

    expect(close).toHaveBeenCalledTimes(1);
    expect(useThreadPopoutStore.getState().popouts).toEqual([]);
  });

  it("leaves the pop-out window open when Focus Mode is inactive or the target gutter is hidden", () => {
    const a = ref("thread-a");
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
