import { personalThreadKey } from "@t3tools/client-runtime/jones/workstreams/personal";
import {
  planPinnedReorder,
  sortPinnedThreadsByOrderKey,
} from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { NativeThreadExternalDrop } from "../../components/workstreams/WorkstreamNativeSidebar";
import { runPersonalPlacement } from "./personalPlacementOperation";

export function isWorkstreamDropLane(
  list: HTMLElement,
  point: { x: number; y: number },
  draggedThreadKey?: string,
) {
  const { ownerDocument } = list;
  // The sortable source card can cover the lane beneath the pointer.
  const hit =
    draggedThreadKey === undefined
      ? ownerDocument.elementFromPoint(point.x, point.y)
      : ownerDocument
          .elementsFromPoint(point.x, point.y)
          .find(
            (element) =>
              element.closest<HTMLElement>("[data-thread-item]")?.dataset.threadItem !==
              draggedThreadKey,
          );
  const lane = hit?.closest("[data-native-workstream]");
  return lane != null && list.contains(lane);
}

export function planWritableSidebarReorder(
  order: readonly string[],
  keysById: ReadonlyMap<string, string | null | undefined>,
  movedId: string,
  writable?: ReadonlySet<string>,
) {
  if (!writable) return planPinnedReorder({ orderedIds: order, keysById, movedId });
  if (!writable.has(movedId)) return null;
  const assignments = planPinnedReorder({
    orderedIds: order.filter((key) => writable.has(key) || keysById.get(key) != null),
    keysById,
    movedId,
  });
  return assignments.every(({ id }) => writable.has(id)) ? assignments : null;
}

export async function reorderPersonalGroupPin(input: {
  readonly thread: EnvironmentThreadShell;
  readonly destinationId: string | null;
  readonly neighbor: EnvironmentThreadShell;
  readonly after: boolean;
  readonly assign?:
    | ((thread: EnvironmentThreadShell, id: string | null) => Promise<boolean>)
    | undefined;
  readonly readPinnedInGroup: () => readonly EnvironmentThreadShell[];
  readonly canReorder: (thread: EnvironmentThreadShell) => boolean;
  readonly reorder: (thread: EnvironmentThreadShell, orderKey: string) => Promise<boolean>;
  /** Pins a thread that is not pinned yet, in its slot. Without it, only pins can move. */
  readonly pin?:
    | ((thread: EnvironmentThreadShell, orderKey: string) => Promise<boolean>)
    | undefined;
  readonly onWaiting: () => void;
  readonly onPositionFailure: (assignmentSaved: boolean, cause: unknown) => void;
}): Promise<boolean> {
  const { assign, destinationId, readPinnedInGroup } = input;
  const pin = input.thread.pinnedAt == null ? input.pin : undefined;
  if (input.thread.pinnedAt == null && !pin) return false;
  const thread = pin
    ? { ...input.thread, pinnedAt: new Date().toISOString(), pinOrderKey: null }
    : input.thread;
  const movedId = personalThreadKey(thread);
  const neighborId = personalThreadKey(input.neighbor);
  const destination = readPinnedInGroup();
  const arrives = assign !== undefined || pin !== undefined;
  if (arrives && destination.some((row) => personalThreadKey(row) === movedId)) return false;
  const pins = sortPinnedThreadsByOrderKey(arrives ? [...destination, thread] : destination);
  const byId = new Map(pins.map((row) => [personalThreadKey(row), row]));
  const moved = byId.get(movedId);
  const neighbor = byId.get(neighborId);
  if (!moved || !neighbor || movedId === neighborId) return false;

  const writable = new Set(pins.filter(input.canReorder).map(personalThreadKey));
  if (!writable.has(movedId) || !writable.has(neighborId)) return false;
  const order = [...byId.keys()].filter((id) => id !== movedId);
  const index = order.indexOf(neighborId) + (input.after ? 1 : 0);
  order.splice(index, 0, movedId);
  const keys = new Map(pins.map((row) => [personalThreadKey(row), row.pinOrderKey ?? null]));
  const alreadyInSlot = order.every((id, position) => id === personalThreadKey(pins[position]!));
  if (!arrives && alreadyInSlot) return true;
  // A new pin always saves its key: without one, pinning picks the last slot.
  const assignments =
    alreadyInSlot && !pin ? [] : planWritableSidebarReorder(order, keys, movedId, writable);
  if (!assignments || (!alreadyInSlot && !assignments.length)) return false;
  const planned = new Map(assignments.map(({ id, orderKey }) => [id, orderKey]));
  const pinKey = planned.get(movedId);
  if (pin && pinKey === undefined) return false;
  const final = sortPinnedThreadsByOrderKey(
    pins.map((row) => ({
      ...row,
      pinOrderKey: planned.get(personalThreadKey(row)) ?? row.pinOrderKey,
    })),
  );
  if (final.some((row, position) => personalThreadKey(row) !== order[position])) return false;
  // The thread is not among the pins until the last write pins it, already holding its key.
  const reorders = pin ? assignments.filter(({ id }) => id !== movedId) : assignments;
  if (pin) keys.delete(movedId);

  return runPersonalPlacement(
    [moved, neighbor, ...assignments.map(({ id }) => byId.get(id)!)],
    input.onWaiting,
    async (write) => {
      let assignmentSaved = false;
      try {
        if (assign) {
          if (!(await write(() => assign(input.thread, destinationId)))) return false;
          assignmentSaved = true;
        }
        const readUnchangedPins = () => {
          const live = readPinnedInGroup();
          if (
            live.length === keys.size &&
            live.every((row) => {
              const key = personalThreadKey(row);
              return keys.has(key) && keys.get(key) === (row.pinOrderKey ?? null);
            })
          )
            return live;
          throw new Error("Pinned Workstream membership or order changed during placement");
        };
        if (!assignments.length) readUnchangedPins();
        for (const { id, orderKey } of reorders) {
          const target = readUnchangedPins().find((row) => personalThreadKey(row) === id);
          if (!target || !input.canReorder(target))
            throw new Error("Pinned thread order is no longer writable");
          const saved = await write(() => input.reorder(target, orderKey));
          if (saved === undefined) return false;
          if (!saved) throw new Error("Pinned thread order was not confirmed");
          keys.set(id, orderKey);
        }
        if (pin && pinKey !== undefined) {
          readUnchangedPins();
          const saved = await write(() => pin(input.thread, pinKey));
          if (saved === undefined) return false;
          if (!saved) throw new Error("Thread pin was not confirmed");
        }
      } catch (cause) {
        input.onPositionFailure(assignmentSaved, cause);
        return false;
      }
      return true;
    },
  );
}

export function dropPinnedThreadOnWorkstream(input: {
  readonly bridge: NativeThreadExternalDrop | null;
  readonly point: { x: number; y: number } | null;
  readonly thread: EnvironmentThreadShell;
  readonly unpin: () => Promise<void>;
  readonly onError: (cause: unknown) => void;
}): boolean {
  if (!input.point || input.thread.pinnedAt == null) return false;
  const placement = input.bridge?.dropExternal(input.point, input.thread, {
    unpin: async () => {
      try {
        await input.unpin();
        return true;
      } catch (cause) {
        input.onError(cause);
        return false;
      }
    },
  });
  if (!placement) return false;
  void placement.catch(input.onError);
  return true;
}
