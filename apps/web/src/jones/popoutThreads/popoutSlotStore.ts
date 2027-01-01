import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../../lib/storage";
import {
  closePopoutSlot,
  EMPTY_POPOUT_SLOTS,
  openProfileInSlot,
  openThreadInSlot,
  openWorkstreamInSlot,
  sanitizePopoutSlots,
  selectProfileThread,
  selectWorkstreamThread,
  setProfileSidebarOpen,
  setWorkstreamSidebarOpen,
  swapPopoutSlots,
  type PopoutSlot,
  type PopoutSlotName,
  type PopoutSlots,
} from "./popoutSlots";

/**
 * Pop-out slots are device-local, saved in browser storage with no server or contract change.
 * Thread, Workstream and profile slots (including picked thread and sidebar state) stay persisted when
 * leaving Focus Mode or restarting so re-entering Focus Mode restores the same gutters.
 */
export const POPOUT_SLOTS_STORAGE_KEY = "jones:popout-threads:v1";

interface PopoutSlotStoreState extends PopoutSlots {
  readonly openThreadInSlot: (slot: PopoutSlotName, ref: ScopedThreadRef) => void;
  readonly openWorkstreamInSlot: (slot: PopoutSlotName, workstreamId: string) => void;
  /** Picks the thread a Workstream slot shows; it does nothing once the slot holds another Workstream. */
  readonly selectWorkstreamThread: (
    slot: PopoutSlotName,
    workstreamId: string,
    ref: ScopedThreadRef,
  ) => void;
  readonly setWorkstreamSidebarOpen: (
    slot: PopoutSlotName,
    workstreamId: string,
    open: boolean,
  ) => void;
  readonly openProfileInSlot: (slot: PopoutSlotName, profileId: string) => void;
  readonly selectProfileThread: (
    slot: PopoutSlotName,
    profileId: string,
    ref: ScopedThreadRef,
  ) => void;
  readonly setProfileSidebarOpen: (slot: PopoutSlotName, profileId: string, open: boolean) => void;
  readonly closeSlot: (slot: PopoutSlotName) => void;
  readonly swapSlots: () => void;
}

function replaceSlots(next: (slots: PopoutSlots) => PopoutSlots) {
  return (state: PopoutSlotStoreState): Partial<PopoutSlots> => {
    const slots = next({ left: state.left, right: state.right });
    return slots.left === state.left && slots.right === state.right ? state : slots;
  };
}

export const usePopoutSlotStore = create<PopoutSlotStoreState>()(
  persist(
    (set) => ({
      ...EMPTY_POPOUT_SLOTS,
      openThreadInSlot: (slot, ref) =>
        set(replaceSlots((slots) => openThreadInSlot(slots, slot, ref))),
      openWorkstreamInSlot: (slot, workstreamId) =>
        set(replaceSlots((slots) => openWorkstreamInSlot(slots, slot, workstreamId))),
      selectWorkstreamThread: (slot, workstreamId, ref) =>
        set(replaceSlots((slots) => selectWorkstreamThread(slots, slot, workstreamId, ref))),
      setWorkstreamSidebarOpen: (slot, workstreamId, open) =>
        set(replaceSlots((slots) => setWorkstreamSidebarOpen(slots, slot, workstreamId, open))),
      openProfileInSlot: (slot, profileId) =>
        set(replaceSlots((slots) => openProfileInSlot(slots, slot, profileId))),
      selectProfileThread: (slot, profileId, ref) =>
        set(replaceSlots((slots) => selectProfileThread(slots, slot, profileId, ref))),
      setProfileSidebarOpen: (slot, profileId, open) =>
        set(replaceSlots((slots) => setProfileSidebarOpen(slots, slot, profileId, open))),
      closeSlot: (slot) => set(replaceSlots((slots) => closePopoutSlot(slots, slot))),
      swapSlots: () => set(replaceSlots(swapPopoutSlots)),
    }),
    {
      name: POPOUT_SLOTS_STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: ({ left, right }) => ({ left, right }),
      // Every read is validated, not only a version change, so a corrupt slot is empty.
      migrate: sanitizePopoutSlots,
      merge: (persisted, current) => ({ ...current, ...sanitizePopoutSlots(persisted) }),
    },
  ),
);

export function usePopoutSlot(slot: PopoutSlotName): PopoutSlot | null {
  return usePopoutSlotStore((state) => state[slot]);
}
