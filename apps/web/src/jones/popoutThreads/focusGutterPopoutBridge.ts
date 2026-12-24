import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-react";
import { useEffect, useRef } from "react";

import { toastManager } from "../../components/ui/toast";
import { m } from "../i18n/messages";
import {
  closeThreadPopout,
  isThreadPoppedOut,
  openThreadPopout,
  threadPopoutsSupported,
  useThreadPopoutStore,
} from "../../threadPopoutStore";
import { useFocusModeSessionStore } from "../focusMode/focusModeSession";
import type { FocusLayoutArrangement } from "../focusMode/resolveFocusLayout";
import { usePopoutSlotStore } from "./popoutSlotStore";
import {
  isSameThread,
  popoutSlotThreadRef,
  type PopoutSlotName,
  type PopoutSlots,
} from "./popoutSlots";
import { useMainThreadRef } from "./useMainThreadRef";

const SLOTS_BY_ARRANGEMENT: Record<FocusLayoutArrangement, ReadonlyArray<PopoutSlotName>> = {
  centered: ["left", "right"],
  "left-aligned": ["right"],
};

interface DetachedGutterPopout {
  readonly ref: ScopedThreadRef;
  readonly key: string;
  readonly token: number;
  state: "opening" | "open";
}

export interface FocusGutterPopoutBridgeDeps {
  readonly supported: boolean;
  readonly getSlots: () => PopoutSlots;
  readonly closeSlot: (slot: PopoutSlotName) => void;
  readonly isPoppedOut: (ref: ScopedThreadRef) => boolean;
  readonly openPopout: (ref: ScopedThreadRef) => Promise<boolean>;
  readonly closePopout: (ref: ScopedThreadRef) => void;
  readonly subscribePopouts: (listener: () => void) => () => void;
  readonly onOpenFailure?: (error?: unknown) => void;
}

export interface FocusGutterPopoutSyncInput {
  readonly active: boolean;
  readonly arrangement: FocusLayoutArrangement | null;
  readonly mainThreadRef: ScopedThreadRef | null;
}

export interface FocusGutterPopoutBridge {
  readonly syncFocusState: (input: FocusGutterPopoutSyncInput) => void;
  readonly dispose: () => void;
}

function visibleSlotsForArrangement(
  arrangement: FocusLayoutArrangement | null,
): ReadonlyArray<PopoutSlotName> {
  if (arrangement === null) return [];
  return SLOTS_BY_ARRANGEMENT[arrangement];
}

/**
 * Moves visible, unparked Focus Mode thread gutters into desktop pop-out windows on Focus Mode
 * exit, and returns them to their gutters on re-entry. Closing a detached window clears its slot;
 * unmount/reload disposes without clearing so persisted slots survive restarts.
 */
export function createFocusGutterPopoutBridge(
  deps: FocusGutterPopoutBridgeDeps,
): FocusGutterPopoutBridge {
  let lastActive: boolean | null = null;
  let lastArrangement: FocusLayoutArrangement | null = null;
  let disposed = false;
  let nextToken = 0;
  const detached: Partial<Record<PopoutSlotName, DetachedGutterPopout>> = {};

  const clearSlotIfMatching = (slot: PopoutSlotName, ref: ScopedThreadRef) => {
    if (isSameThread(popoutSlotThreadRef(deps.getSlots()[slot]), ref)) {
      deps.closeSlot(slot);
    }
  };

  const reclaimSlot = (slot: PopoutSlotName) => {
    const entry = detached[slot];
    if (!entry) return;
    // Remove tracking before closing so the store listener does not mistake this for a user close.
    delete detached[slot];
    if (isSameThread(popoutSlotThreadRef(deps.getSlots()[slot]), entry.ref)) {
      deps.closePopout(entry.ref);
    }
  };

  const detachSlot = (slot: PopoutSlotName, ref: ScopedThreadRef) => {
    const token = ++nextToken;
    const key = scopedThreadKey(ref);
    const record: DetachedGutterPopout = { ref, key, token, state: "opening" };
    detached[slot] = record;
    void deps.openPopout(ref).then(
      (opened) => {
        if (disposed) return;
        const current = detached[slot];
        if (current?.token !== token) {
          // Focus Mode re-entered (or the slot changed) while the pop-out window was opening.
          if (lastActive === true && opened && deps.isPoppedOut(ref)) {
            deps.closePopout(ref);
          }
          return;
        }
        if (!opened) {
          delete detached[slot];
          deps.onOpenFailure?.();
          return;
        }
        if (!deps.isPoppedOut(ref)) {
          // The user closed the popup window while it was still loading.
          delete detached[slot];
          clearSlotIfMatching(slot, ref);
          return;
        }
        current.state = "open";
      },
      (error: unknown) => {
        if (disposed) return;
        if (detached[slot]?.token !== token) return;
        delete detached[slot];
        deps.onOpenFailure?.(error);
      },
    );
  };

  const unsubscribePopouts = deps.supported
    ? deps.subscribePopouts(() => {
        if (disposed) return;
        for (const slot of ["left", "right"] as const) {
          const entry = detached[slot];
          if (!entry) continue;
          const openNow = deps.isPoppedOut(entry.ref);
          if (entry.state === "opening" && openNow) {
            entry.state = "open";
          } else if (entry.state === "open" && !openNow) {
            delete detached[slot];
            clearSlotIfMatching(slot, entry.ref);
          }
        }
      })
    : () => {};

  return {
    syncFocusState: ({ active, arrangement, mainThreadRef }) => {
      if (disposed || !deps.supported) {
        lastActive = active;
        lastArrangement = arrangement;
        return;
      }
      if (lastActive === null) {
        lastActive = active;
        lastArrangement = arrangement;
        return;
      }
      if (lastActive && !active) {
        const slots = deps.getSlots();
        const exitedSlots = visibleSlotsForArrangement(lastArrangement ?? "centered");
        lastActive = false;
        lastArrangement = null;
        for (const slot of exitedSlots) {
          const ref = popoutSlotThreadRef(slots[slot]);
          if (ref === null) continue;
          if (isSameThread(ref, mainThreadRef)) continue;
          if (deps.isPoppedOut(ref)) continue;
          detachSlot(slot, ref);
        }
        return;
      }
      if (active) {
        lastActive = true;
        lastArrangement = arrangement;
        for (const slot of visibleSlotsForArrangement(arrangement ?? "centered")) {
          reclaimSlot(slot);
        }
        return;
      }
      lastActive = active;
      lastArrangement = arrangement;
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      unsubscribePopouts();
      delete detached.left;
      delete detached.right;
    },
  };
}

/**
 * If a thread is already open in a desktop pop-out window and the user explicitly places it into
 * a currently visible Focus Mode gutter, close its desktop window so it moves straight into the
 * gutter without a duplicate editor.
 */
export function reclaimPopoutForActiveGutter(slot: PopoutSlotName, ref: ScopedThreadRef): void {
  const arrangement = useFocusModeSessionStore.getState().activeArrangement;
  if (arrangement === null) return;
  if (!visibleSlotsForArrangement(arrangement).includes(slot)) return;
  if (isThreadPoppedOut(ref)) closeThreadPopout(ref);
}

const loadThreadPopoutChat = () => import("../../components/threadPopoutChat");

function reportDetachedPopoutFailure(error?: unknown): void {
  toastManager.add({
    type: "error",
    title: m(msg("Could not open the thread window")),
    ...(error instanceof Error ? { description: error.message } : {}),
  });
}

/**
 * Mounts the Focus Mode gutter <-> desktop pop-out window bridge inside `FocusShell`.
 * On non-Electron (web) clients it is a no-op and slots stay quietly persisted.
 */
export function useFocusGutterPopoutBridge(input: {
  readonly active: boolean;
  readonly arrangement: FocusLayoutArrangement | null;
}): void {
  const mainThreadRef = useMainThreadRef();
  const bridgeRef = useRef<FocusGutterPopoutBridge | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to desktop pop-out lifecycle and page teardown for the mounted FocusShell lifetime
  useEffect(() => {
    const bridge = createFocusGutterPopoutBridge({
      supported: threadPopoutsSupported,
      getSlots: () => {
        const { left, right } = usePopoutSlotStore.getState();
        return { left, right };
      },
      closeSlot: (slot) => usePopoutSlotStore.getState().closeSlot(slot),
      isPoppedOut: isThreadPoppedOut,
      openPopout: (ref) => openThreadPopout(ref, loadThreadPopoutChat),
      closePopout: closeThreadPopout,
      subscribePopouts: (listener) => useThreadPopoutStore.subscribe(listener),
      onOpenFailure: reportDetachedPopoutFailure,
    });
    bridgeRef.current = bridge;
    // Page reload or window close destroys child pop-out windows; stop tracking first so persisted
    // Focus Mode gutter slots are preserved across restarts.
    const onTeardown = () => bridge.dispose();
    window.addEventListener("beforeunload", onTeardown);
    window.addEventListener("pagehide", onTeardown);
    return () => {
      window.removeEventListener("beforeunload", onTeardown);
      window.removeEventListener("pagehide", onTeardown);
      bridge.dispose();
      bridgeRef.current = null;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives desktop pop-out detach and re-dock transitions whenever Focus Mode enters, exits, or changes arrangement
  useEffect(() => {
    bridgeRef.current?.syncFocusState({
      active: input.active,
      arrangement: input.arrangement,
      mainThreadRef,
    });
  }, [input.active, input.arrangement, mainThreadRef]);
}
