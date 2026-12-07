import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/**
 * Pop-out slots hold a thread beside the main chat: the left and right gutters in Focus Mode, one
 * docked column when windowed. This module is the pure model; the store persists it.
 */
export type PopoutSlotName = "left" | "right";

export const POPOUT_SLOT_NAMES: ReadonlyArray<PopoutSlotName> = ["left", "right"];

/**
 * Tagged so a later kind, such as a workstream, can share the slots without changing what is
 * already saved. A build that does not know a saved kind drops that slot instead of guessing.
 */
export interface PopoutSlot {
  readonly kind: "thread";
  readonly ref: ScopedThreadRef;
}

export interface PopoutSlots {
  readonly left: PopoutSlot | null;
  readonly right: PopoutSlot | null;
}

export const EMPTY_POPOUT_SLOTS: PopoutSlots = { left: null, right: null };

const isScopedThreadRef = Schema.is(ScopedThreadRef);

function otherPopoutSlot(slot: PopoutSlotName): PopoutSlotName {
  return slot === "left" ? "right" : "left";
}

export function threadSlot(ref: ScopedThreadRef): PopoutSlot {
  return { kind: "thread", ref: scopeThreadRef(ref.environmentId, ref.threadId) };
}

export function isSameThread(a: ScopedThreadRef | null, b: ScopedThreadRef | null): boolean {
  return a !== null && b !== null && scopedThreadKey(a) === scopedThreadKey(b);
}

/** The slot already showing `ref`, so a thread is never offered a second place. */
export function slotHoldingThread(slots: PopoutSlots, ref: ScopedThreadRef): PopoutSlotName | null {
  return POPOUT_SLOT_NAMES.find((name) => isSameThread(slots[name]?.ref ?? null, ref)) ?? null;
}

/**
 * Shows `ref` in `slot`. A thread already in the other slot trades places with this slot's thread,
 * so the same thread is never in both and the thread it displaces keeps a slot. With this slot
 * empty that trade is a plain move. Returns the same object when nothing changes.
 */
export function openThreadInSlot(
  slots: PopoutSlots,
  slot: PopoutSlotName,
  ref: ScopedThreadRef,
): PopoutSlots {
  if (isSameThread(slots[slot]?.ref ?? null, ref)) return slots;
  const other = otherPopoutSlot(slot);
  const fromOther = isSameThread(slots[other]?.ref ?? null, ref);
  return {
    ...slots,
    [slot]: threadSlot(ref),
    ...(fromOther ? { [other]: slots[slot] } : {}),
  };
}

export function closePopoutSlot(slots: PopoutSlots, slot: PopoutSlotName): PopoutSlots {
  return slots[slot] === null ? slots : { ...slots, [slot]: null };
}

export function swapPopoutSlots(slots: PopoutSlots): PopoutSlots {
  return slots.left === null && slots.right === null
    ? slots
    : { left: slots.right, right: slots.left };
}

function sanitizeSlot(value: unknown): PopoutSlot | null {
  if (typeof value !== "object" || value === null) return null;
  const { kind, ref } = value as { kind?: unknown; ref?: unknown };
  if (kind !== "thread" || !isScopedThreadRef(ref)) return null;
  return threadSlot(ref);
}

/**
 * Reads slots from storage that another build, a hand edit or a failed write may have left
 * behind. Each slot stands alone: a corrupt one is empty and never costs the other. A thread saved
 * in both slots stays in the left one.
 */
export function sanitizePopoutSlots(value: unknown): PopoutSlots {
  const stored =
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const left = sanitizeSlot(stored.left);
  const right = sanitizeSlot(stored.right);
  return { left, right: isSameThread(left?.ref ?? null, right?.ref ?? null) ? null : right };
}

/**
 * What a slot shows now. A slot whose thread is the main chat's is `parked`: it keeps its thread
 * but mounts nothing, so one thread never has two live composers, drafts or read watermarks. It
 * returns to `live` when the main chat moves to another thread.
 */
export type PopoutSlotPresence = "empty" | "parked" | "live";

export function resolvePopoutSlotPresence(
  slot: PopoutSlot | null,
  mainThreadRef: ScopedThreadRef | null,
): PopoutSlotPresence {
  if (slot === null) return "empty";
  return isSameThread(slot.ref, mainThreadRef) ? "parked" : "live";
}
