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
  readonly onWaiting: () => void;
  readonly onPositionFailure: (assignmentSaved: boolean, cause: unknown) => void;
}): Promise<boolean> {
  const { assign, thread, destinationId, readPinnedInGroup } = input;
  if (thread.pinnedAt == null) return false;
  const movedId = personalThreadKey(thread);
  const neighborId = personalThreadKey(input.neighbor);
  const destination = readPinnedInGroup();
  if (assign && destination.some((pin) => personalThreadKey(pin) === movedId)) return false;
  const pins = sortPinnedThreadsByOrderKey(assign ? [...destination, thread] : destination);
  const byId = new Map(pins.map((pin) => [personalThreadKey(pin), pin]));
  const moved = byId.get(movedId);
  const neighbor = byId.get(neighborId);
  if (!moved || !neighbor || movedId === neighborId) return false;

  const writable = new Set(pins.filter(input.canReorder).map(personalThreadKey));
  if (!writable.has(movedId) || !writable.has(neighborId)) return false;
  const order = [...byId.keys()].filter((id) => id !== movedId);
  const index = order.indexOf(neighborId) + (input.after ? 1 : 0);
  order.splice(index, 0, movedId);
  const keys = new Map(pins.map((pin) => [personalThreadKey(pin), pin.pinOrderKey]));
  const alreadyInSlot = order.every((id, position) => id === personalThreadKey(pins[position]!));
  if (!assign && alreadyInSlot) return true;
  const assignments = alreadyInSlot
    ? []
    : planWritableSidebarReorder(order, keys, movedId, writable);
  if (!assignments || (!alreadyInSlot && !assignments.length)) return false;
  const planned = new Map(assignments.map(({ id, orderKey }) => [id, orderKey]));
  const final = sortPinnedThreadsByOrderKey(
    pins.map((pin) => ({
      ...pin,
      pinOrderKey: planned.get(personalThreadKey(pin)) ?? pin.pinOrderKey,
    })),
  );
  if (final.some((pin, position) => personalThreadKey(pin) !== order[position])) return false;

  return runPersonalPlacement(
    [moved, neighbor, ...assignments.map(({ id }) => byId.get(id)!)],
    input.onWaiting,
    async (write) => {
      let assignmentSaved = false;
      try {
        if (assign) {
          if (!(await write(() => assign(thread, destinationId)))) return false;
          assignmentSaved = true;
        }
        const readUnchangedPins = () => {
          const live = readPinnedInGroup();
          if (
            live.length === keys.size &&
            live.every((pin) => {
              const key = personalThreadKey(pin);
              return keys.has(key) && keys.get(key) === pin.pinOrderKey;
            })
          )
            return live;
          throw new Error("Pinned Workstream membership or order changed during placement");
        };
        if (!assignments.length) readUnchangedPins();
        for (const { id, orderKey } of assignments) {
          const target = readUnchangedPins().find((pin) => personalThreadKey(pin) === id);
          if (!target || !input.canReorder(target))
            throw new Error("Pinned thread order is no longer writable");
          const saved = await write(() => input.reorder(target, orderKey));
          if (saved === undefined) return false;
          if (!saved) throw new Error("Pinned thread order was not confirmed");
          keys.set(id, orderKey);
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
