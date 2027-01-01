import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";

/**
 * Pop-out slots hold a thread, a Workstream or a sidebar profile in the left and right gutters in Focus Mode.
 * Leaving Focus Mode hides the gutters while keeping slots persisted in storage so re-entering
 * Focus Mode restores them. This module is the pure model; the store persists it.
 */
export type PopoutSlotName = "left" | "right";

const POPOUT_SLOT_NAMES: ReadonlyArray<PopoutSlotName> = ["left", "right"];

/** One thread in a pane of its own. */
export interface ThreadPopoutSlot {
  readonly kind: "thread";
  readonly ref: ScopedThreadRef;
}

/**
 * A Workstream workspace: the Workstream's own sidebar beside the live thread chosen in it.
 * `selectedThreadRef` is absent until a thread is picked, and the pane then shows the
 * Workstream's top thread. `sidebarOpen` is absent until the sidebar is toggled by hand, and the
 * pane then opens it when the gutter is wide enough.
 */
export interface WorkstreamPopoutSlot {
  readonly kind: "workstream";
  readonly workstreamId: string;
  readonly selectedThreadRef?: ScopedThreadRef | null;
  readonly sidebarOpen?: boolean;
}

/**
 * A profile workspace: every Workstream and loose thread of one sidebar profile beside the live
 * thread chosen in it. The optional fields work as they do for a Workstream.
 */
export interface ProfilePopoutSlot {
  readonly kind: "profile";
  readonly profileId: string;
  readonly selectedThreadRef?: ScopedThreadRef | null;
  readonly sidebarOpen?: boolean;
}

/**
 * Tagged so a kind can be added without changing what is already saved. A build that does not
 * know a saved kind drops that slot instead of guessing.
 */
export type PopoutSlot = ThreadPopoutSlot | WorkstreamPopoutSlot | ProfilePopoutSlot;

export interface PopoutSlots {
  readonly left: PopoutSlot | null;
  readonly right: PopoutSlot | null;
}

export const EMPTY_POPOUT_SLOTS: PopoutSlots = { left: null, right: null };

const isScopedThreadRef = Schema.is(ScopedThreadRef);

function otherPopoutSlot(slot: PopoutSlotName): PopoutSlotName {
  return slot === "left" ? "right" : "left";
}

export function threadSlot(ref: ScopedThreadRef): ThreadPopoutSlot {
  return { kind: "thread", ref: scopeThreadRef(ref.environmentId, ref.threadId) };
}

const pickedThread = (ref: ScopedThreadRef | null | undefined) =>
  ref ? { selectedThreadRef: scopeThreadRef(ref.environmentId, ref.threadId) } : {};

export function workstreamSlot(
  workstreamId: string,
  selectedThreadRef?: ScopedThreadRef | null,
): WorkstreamPopoutSlot {
  return { kind: "workstream", workstreamId, ...pickedThread(selectedThreadRef) };
}

export function profileSlot(
  profileId: string,
  selectedThreadRef?: ScopedThreadRef | null,
): ProfilePopoutSlot {
  return { kind: "profile", profileId, ...pickedThread(selectedThreadRef) };
}

export function isSameThread(a: ScopedThreadRef | null, b: ScopedThreadRef | null): boolean {
  return a !== null && b !== null && scopedThreadKey(a) === scopedThreadKey(b);
}

/** The thread a slot shows as its own, or `null` for an empty slot, a Workstream or a profile. */
export function popoutSlotThreadRef(slot: PopoutSlot | null | undefined): ScopedThreadRef | null {
  return slot?.kind === "thread" ? slot.ref : null;
}

/** The Workstream a slot shows, or `null` for any other slot. */
export function popoutSlotWorkstreamId(slot: PopoutSlot | null | undefined): string | null {
  return slot?.kind === "workstream" ? slot.workstreamId : null;
}

/** Whether two slots hold the same thing: the same thread, Workstream or profile. */
function isSameSlotContent(a: PopoutSlot | null, b: PopoutSlot | null): boolean {
  if (a === null || b === null) return false;
  if (a.kind === "thread" && b.kind === "thread") return isSameThread(a.ref, b.ref);
  if (a.kind === "profile" && b.kind === "profile") return a.profileId === b.profileId;
  return a.kind === "workstream" && b.kind === "workstream" && a.workstreamId === b.workstreamId;
}

/**
 * The slot already showing `ref` as its own thread, so a thread is never offered a second place.
 * A Workstream or profile slot is not one: the thread it shows is picked inside it and follows its
 * membership.
 */
export function slotHoldingThread(slots: PopoutSlots, ref: ScopedThreadRef): PopoutSlotName | null {
  return (
    POPOUT_SLOT_NAMES.find((name) => isSameThread(popoutSlotThreadRef(slots[name]), ref)) ?? null
  );
}

/** The slot already showing the Workstream `workstreamId`, so a Workstream is never in both. */
export function slotHoldingWorkstream(
  slots: PopoutSlots,
  workstreamId: string,
): PopoutSlotName | null {
  return (
    POPOUT_SLOT_NAMES.find((name) => popoutSlotWorkstreamId(slots[name]) === workstreamId) ?? null
  );
}

/**
 * Moves `incoming` into `slot`. When the other slot already shows the same thing, the two trade
 * places, so nothing is in both and what this slot held keeps a place. Returns the same object when
 * nothing changes.
 */
function placeInSlot(slots: PopoutSlots, slot: PopoutSlotName, incoming: PopoutSlot): PopoutSlots {
  if (isSameSlotContent(slots[slot], incoming)) return slots;
  const other = otherPopoutSlot(slot);
  const fromOther = isSameSlotContent(slots[other], incoming);
  return {
    ...slots,
    // Moving between gutters keeps what the slot remembered, such as its selected thread.
    [slot]: fromOther ? slots[other] : incoming,
    ...(fromOther ? { [other]: slots[slot] } : {}),
  };
}

/**
 * Shows `ref` in `slot`. A thread already in the other slot trades places with this slot's
 * contents, so the same thread is never in both and what it displaces keeps a slot. With this slot
 * empty that trade is a plain move. Returns the same object when nothing changes.
 */
export function openThreadInSlot(
  slots: PopoutSlots,
  slot: PopoutSlotName,
  ref: ScopedThreadRef,
): PopoutSlots {
  return placeInSlot(slots, slot, threadSlot(ref));
}

/**
 * Shows the Workstream `workstreamId` in `slot`, starting at its top thread. A Workstream already
 * in the other slot trades places with this slot's contents, like a thread does.
 */
export function openWorkstreamInSlot(
  slots: PopoutSlots,
  slot: PopoutSlotName,
  workstreamId: string,
): PopoutSlots {
  return placeInSlot(slots, slot, workstreamSlot(workstreamId));
}

/** Shows a sidebar profile in `slot`, trading places like a Workstream does. */
export function openProfileInSlot(
  slots: PopoutSlots,
  slot: PopoutSlotName,
  profileId: string,
): PopoutSlots {
  return placeInSlot(slots, slot, profileSlot(profileId));
}

/** Applies a change only while `slot` still shows what `expected` shows. */
function pickInWorkspace(
  slots: PopoutSlots,
  slot: PopoutSlotName,
  expected: WorkstreamPopoutSlot | ProfilePopoutSlot,
  ref: ScopedThreadRef,
): PopoutSlots {
  const current = slots[slot];
  if (current === null || current.kind === "thread" || !isSameSlotContent(current, expected))
    return slots;
  if (isSameThread(current.selectedThreadRef ?? null, ref)) return slots;
  return { ...slots, [slot]: { ...current, ...pickedThread(ref) } };
}

function setWorkspaceSidebarOpen(
  slots: PopoutSlots,
  slot: PopoutSlotName,
  expected: WorkstreamPopoutSlot | ProfilePopoutSlot,
  open: boolean,
): PopoutSlots {
  const current = slots[slot];
  if (current === null || current.kind === "thread" || !isSameSlotContent(current, expected))
    return slots;
  if (current.sidebarOpen === open) return slots;
  return { ...slots, [slot]: { ...current, sidebarOpen: open } };
}

/**
 * Picks the thread a Workstream slot shows. It applies only while `slot` still holds
 * `workstreamId`, so a click that races a swap or a close changes nothing.
 */
export function selectWorkstreamThread(
  slots: PopoutSlots,
  slot: PopoutSlotName,
  workstreamId: string,
  ref: ScopedThreadRef,
): PopoutSlots {
  return pickInWorkspace(slots, slot, workstreamSlot(workstreamId), ref);
}

/** Picks the thread a profile slot shows, with the same guard as `selectWorkstreamThread`. */
export function selectProfileThread(
  slots: PopoutSlots,
  slot: PopoutSlotName,
  profileId: string,
  ref: ScopedThreadRef,
): PopoutSlots {
  return pickInWorkspace(slots, slot, profileSlot(profileId), ref);
}

/** Remembers whether a Workstream slot's sidebar is open; the same guard as `selectWorkstreamThread`. */
export function setWorkstreamSidebarOpen(
  slots: PopoutSlots,
  slot: PopoutSlotName,
  workstreamId: string,
  open: boolean,
): PopoutSlots {
  return setWorkspaceSidebarOpen(slots, slot, workstreamSlot(workstreamId), open);
}

export function setProfileSidebarOpen(
  slots: PopoutSlots,
  slot: PopoutSlotName,
  profileId: string,
  open: boolean,
): PopoutSlots {
  return setWorkspaceSidebarOpen(slots, slot, profileSlot(profileId), open);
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
  const stored = value as {
    kind?: unknown;
    ref?: unknown;
    workstreamId?: unknown;
    profileId?: unknown;
    selectedThreadRef?: unknown;
    sidebarOpen?: unknown;
  };
  if (stored.kind === "thread")
    return isScopedThreadRef(stored.ref) ? threadSlot(stored.ref) : null;
  if (stored.kind !== "workstream" && stored.kind !== "profile") return null;
  const id = stored.kind === "workstream" ? stored.workstreamId : stored.profileId;
  if (typeof id !== "string" || id.length === 0) return null;
  // Each remembered field stands alone: a malformed one is forgotten and the workspace stays.
  const picked = isScopedThreadRef(stored.selectedThreadRef) ? stored.selectedThreadRef : null;
  const slot = stored.kind === "workstream" ? workstreamSlot(id, picked) : profileSlot(id, picked);
  return typeof stored.sidebarOpen === "boolean"
    ? { ...slot, sidebarOpen: stored.sidebarOpen }
    : slot;
}

/**
 * Reads slots from storage that another build, a hand edit or a failed write may have left
 * behind. Each slot stands alone: a corrupt one is empty and never costs the other. A thread,
 * Workstream or profile saved in both slots stays in the left one.
 */
export function sanitizePopoutSlots(value: unknown): PopoutSlots {
  const stored =
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const left = sanitizeSlot(stored.left);
  const right = sanitizeSlot(stored.right);
  return { left, right: isSameSlotContent(left, right) ? null : right };
}

/**
 * What a slot shows now. A thread slot whose thread is the main chat's is `parked`: it keeps its
 * thread but mounts nothing, so one thread never has two live composers, drafts or read
 * watermarks. It returns to `live` when the main chat moves to another thread. A Workstream or profile
 * slot is always `live`: its sidebar stays usable, and only its chat parks, as the pane decides.
 */
export type PopoutSlotPresence = "empty" | "parked" | "live";

export function resolvePopoutSlotPresence(
  slot: PopoutSlot | null,
  mainThreadRef: ScopedThreadRef | null,
): PopoutSlotPresence {
  if (slot === null) return "empty";
  if (slot.kind !== "thread") return "live";
  return isSameThread(slot.ref, mainThreadRef) ? "parked" : "live";
}
