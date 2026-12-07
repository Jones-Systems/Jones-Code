import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../../lib/storage";
import {
  closePopoutSlot,
  EMPTY_POPOUT_SLOTS,
  openThreadInSlot,
  sanitizePopoutSlots,
  swapPopoutSlots,
  type PopoutSlot,
  type PopoutSlotName,
  type PopoutSlots,
} from "./popoutSlots";

/**
 * Pop-out slots are device-local, like Focus Mode: what sits beside the chat belongs to one
 * display, so it is saved in this browser's storage and needs no server or contract change.
 */
export const POPOUT_SLOTS_STORAGE_KEY = "jones:popout-threads:v1";

interface PopoutSlotStoreState extends PopoutSlots {
  readonly openThreadInSlot: (slot: PopoutSlotName, ref: ScopedThreadRef) => void;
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
