import { workstreamContextRecord } from "@t3tools/shared/composerContextReferences";
import type { DragEvent } from "react";
import { useComposerDraftStore, type ComposerThreadTarget } from "../../composerDraftStore";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { workstreamContextReference } from "../../lib/composerContextRecords";

export const workstreamDragType = "application/x-jones-workstream";
const overAttribute = "data-workstream-reference-over";
const assignTargetAttribute = "data-workstream-assign-drop-target";
const assignOverAttribute = "data-workstream-assign-over";
const ASSIGN_HORIZONTAL_EXPAND_RATIO = 0.5;
const ASSIGN_HORIZONTAL_MIN_EXPAND_PX = 48;
const ASSIGN_BOTTOM_EXPAND_RATIO = 1.5;
const ASSIGN_BOTTOM_MIN_EXPAND_PX = 48;

export interface WorkstreamReference {
  readonly id: string;
  readonly name: string;
}

interface WorkstreamAssignDropCallbacks {
  readonly canDrop: (reference: WorkstreamReference) => boolean;
  readonly assign: (reference: WorkstreamReference) => void;
}

const assignCallbacksByElement = new WeakMap<HTMLElement, WorkstreamAssignDropCallbacks>();

let activeDrag: { source: HTMLElement; id: string; reference: WorkstreamReference } | null = null;
let over: HTMLElement | null = null;
let assignOver: HTMLElement | null = null;

/**
 * Forgiving drop zone around the new-thread Workstream picker.
 * Expands left, right, and downward so drops near the picker still assign the thread's
 * workstream, while keeping the top edge flush so drops in the composer above continue
 * inserting a workstream reference into the draft.
 */
function isPointInWorkstreamAssignZone(
  rect: Pick<DOMRectReadOnly, "left" | "right" | "top" | "bottom" | "width" | "height">,
  point: { readonly x: number; readonly y: number },
): boolean {
  if (rect.width <= 0 || rect.height <= 0) return false;
  const horizontalPad = Math.max(
    rect.width * ASSIGN_HORIZONTAL_EXPAND_RATIO,
    ASSIGN_HORIZONTAL_MIN_EXPAND_PX,
  );
  const bottomPad = Math.max(rect.height * ASSIGN_BOTTOM_EXPAND_RATIO, ASSIGN_BOTTOM_MIN_EXPAND_PX);
  return (
    point.x >= rect.left - horizontalPad &&
    point.x <= rect.right + horizontalPad &&
    point.y >= rect.top &&
    point.y <= rect.bottom + bottomPad
  );
}

function hasPointerCoordinates(event: DragEvent<HTMLElement>): boolean {
  return event.clientX !== 0 || event.clientY !== 0;
}

function resolveForgivingAssignTarget(
  column: HTMLElement,
  event: DragEvent<HTMLElement>,
): HTMLElement | null {
  if (!hasPointerCoordinates(event)) return null;
  const target = column.querySelector<HTMLElement>(`[${assignTargetAttribute}]`);
  if (!target) return null;
  return isPointInWorkstreamAssignZone(target.getBoundingClientRect(), {
    x: event.clientX,
    y: event.clientY,
  })
    ? target
    : null;
}

function handleAssignDragOver(
  target: HTMLElement,
  callbacks: WorkstreamAssignDropCallbacks | undefined,
  event: DragEvent<HTMLElement>,
) {
  if (!activeDrag?.source.isConnected || !event.dataTransfer.types.includes(workstreamDragType)) {
    return;
  }
  setOver(null);
  if (!callbacks || !callbacks.canDrop(activeDrag.reference)) {
    setAssignOver(null);
    event.stopPropagation();
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  event.dataTransfer.dropEffect = "move";
  setAssignOver(target);
}

function handleAssignDrop(
  callbacks: WorkstreamAssignDropCallbacks | undefined,
  event: DragEvent<HTMLElement>,
) {
  if (!activeDrag?.source.isConnected || !event.dataTransfer.types.includes(workstreamDragType)) {
    return;
  }
  if (event.dataTransfer.getData(workstreamDragType) !== activeDrag.id) return;
  event.preventDefault();
  event.stopPropagation();
  const { reference } = activeDrag;
  const eligible = callbacks?.canDrop(reference) ?? false;
  finishWorkstreamReferenceDrag();
  if (eligible) callbacks?.assign(reference);
}

function setOver(target: HTMLElement | null) {
  if (target === over) return;
  over?.removeAttribute(overAttribute);
  target?.setAttribute(overAttribute, "");
  over = target;
}

function setAssignOver(target: HTMLElement | null) {
  if (target === assignOver) return;
  assignOver?.removeAttribute(assignOverAttribute);
  target?.setAttribute(assignOverAttribute, "");
  assignOver = target;
}

export function finishWorkstreamReferenceDrag() {
  activeDrag = null;
  setOver(null);
  setAssignOver(null);
}

export function startWorkstreamReferenceDrag(
  event: DragEvent<HTMLDivElement>,
  id: string,
  reference: WorkstreamReference,
) {
  finishWorkstreamReferenceDrag();
  // The browser may expose transfer data outside the window. Keep the reference in this renderer.
  event.dataTransfer.setData(workstreamDragType, id);
  event.dataTransfer.effectAllowed = "copyMove";
  activeDrag = { source: event.currentTarget, id, reference };
}

function isInsideAssignTarget(target: EventTarget | null) {
  return target instanceof Element && target.closest(`[${assignTargetAttribute}]`) !== null;
}

export function workstreamReferenceDropHandlers(insert: (reference: WorkstreamReference) => void) {
  const accepts = (event: DragEvent<HTMLDivElement>) =>
    activeDrag?.source.isConnected &&
    event.dataTransfer.types.includes(workstreamDragType) &&
    event.target instanceof Element &&
    event.target.closest("[data-chat-column]") === event.currentTarget;

  return {
    onDragOverCapture(event: DragEvent<HTMLDivElement>) {
      if (!accepts(event)) return;
      if (isInsideAssignTarget(event.target)) {
        setOver(null);
        return;
      }
      const forgivingTarget = resolveForgivingAssignTarget(event.currentTarget, event);
      if (forgivingTarget !== null) {
        handleAssignDragOver(forgivingTarget, assignCallbacksByElement.get(forgivingTarget), event);
        return;
      }
      setAssignOver(null);
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "copy";
      setOver(event.currentTarget);
    },
    onDragLeaveCapture(event: DragEvent<HTMLDivElement>) {
      if (
        event.relatedTarget instanceof Node &&
        event.currentTarget.contains(event.relatedTarget)
      ) {
        return;
      }
      if (over === event.currentTarget) {
        setOver(null);
      }
      if (assignOver !== null && event.currentTarget.contains(assignOver)) {
        setAssignOver(null);
      }
    },
    onDropCapture(event: DragEvent<HTMLDivElement>) {
      if (!accepts(event) || !activeDrag) return;
      if (isInsideAssignTarget(event.target)) {
        setOver(null);
        return;
      }
      const forgivingTarget = resolveForgivingAssignTarget(event.currentTarget, event);
      if (forgivingTarget !== null) {
        handleAssignDrop(assignCallbacksByElement.get(forgivingTarget), event);
        return;
      }
      if (event.dataTransfer.getData(workstreamDragType) !== activeDrag.id) return;
      event.preventDefault();
      event.stopPropagation();
      const { reference } = activeDrag;
      finishWorkstreamReferenceDrag();
      insert(reference);
    },
  };
}

export function workstreamAssignDropHandlers({
  canDrop,
  assign,
}: {
  canDrop: (reference: WorkstreamReference) => boolean;
  assign: (reference: WorkstreamReference) => void;
}) {
  const callbacks: WorkstreamAssignDropCallbacks = { canDrop, assign };
  return {
    [assignTargetAttribute]: "",
    ref(element: HTMLElement | null) {
      if (element === null) return;
      assignCallbacksByElement.set(element, callbacks);
      return () => {
        if (assignCallbacksByElement.get(element) === callbacks) {
          assignCallbacksByElement.delete(element);
        }
      };
    },
    onDragOver(event: DragEvent<HTMLElement>) {
      handleAssignDragOver(event.currentTarget, callbacks, event);
    },
    onDragLeave(event: DragEvent<HTMLElement>) {
      if (assignOver !== event.currentTarget) return;
      if (event.relatedTarget instanceof Node && assignOver.contains(event.relatedTarget)) return;
      if (
        hasPointerCoordinates(event) &&
        isPointInWorkstreamAssignZone(event.currentTarget.getBoundingClientRect(), {
          x: event.clientX,
          y: event.clientY,
        })
      ) {
        return;
      }
      setAssignOver(null);
    },
    onDrop(event: DragEvent<HTMLElement>) {
      handleAssignDrop(callbacks, event);
    },
  };
}

export function insertWorkstreamReference({
  target,
  reference,
  prompt,
  insertAtEnd,
}: {
  target: ComposerThreadTarget;
  reference: WorkstreamReference;
  prompt: string;
  insertAtEnd: (text: string) => boolean;
}): boolean {
  const record = workstreamContextRecord(reference.id, reference.name);
  const mention = formatInlineContextReference(workstreamContextReference(record));
  const leading = prompt.length > 0 && !/\s$/.test(prompt) ? " " : "";
  if (!insertAtEnd(`${leading}${mention} `)) {
    return false;
  }
  useComposerDraftStore.getState().addWorkstreamContexts(target, [record], {
    appendReference: false,
  });
  return true;
}
