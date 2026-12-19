import { workstreamContextRecord } from "@t3tools/shared/composerContextReferences";
import type { DragEvent } from "react";
import { useComposerDraftStore, type ComposerThreadTarget } from "../../composerDraftStore";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { workstreamContextReference } from "../../lib/composerContextRecords";

export const workstreamDragType = "application/x-jones-workstream";
const overAttribute = "data-workstream-reference-over";
const assignTargetAttribute = "data-workstream-assign-drop-target";
const assignOverAttribute = "data-workstream-assign-over";
const assignTargetSelector = `[${assignTargetAttribute}]`;
const chatColumnSelector = "[data-chat-column]";
const rightActionSelector =
  '[data-chat-composer-actions="right"] :is(button, a[href], input, select, textarea, [role="button"], [role="combobox"], [tabindex])';
/** Marks a surface where a dragged Workstream opens in a pop-out slot instead of becoming a link. */
const paneTargetAttribute = "data-workstream-pane-drop";
const paneOverAttribute = "data-workstream-pane-over";
const paneLabelAttribute = "data-jones-workstream-drop-label";
/** Set on the document for as long as a Workstream is being dragged, so styles can outline gutters. */
const dragMarkerAttribute = "data-workstream-drag";
const composerFormSelector = '[data-chat-composer-form="true"]';

type AssignDropMode = "footer" | "inline";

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
let paneOver: HTMLElement | null = null;

/**
 * Keep the top edge flush so Workstream drops in the composer text still insert references.
 */
function isPointInWorkstreamAssignZone(
  target: HTMLElement,
  point: { readonly x: number; readonly y: number },
): boolean {
  const rect = target.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const bottomPad = Math.max(rect.height * 1.5, 48);
  if (point.y < rect.top || point.y > rect.bottom + bottomPad) return false;

  const inline = target.getAttribute(assignTargetAttribute) === "inline";
  const horizontalPad = Math.max(rect.width * 0.5, 48);
  const card = inline ? target.closest('[data-slot="composer-host"], form') : null;
  const leftBound = card
    ? Math.min(rect.left, card.getBoundingClientRect().left)
    : rect.left - horizontalPad;
  const rightPad = inline ? Math.max(rect.width * 0.25, 24) : horizontalPad;
  if (point.x < leftBound || point.x > rect.right + rightPad) return false;

  if (inline && point.x >= rect.right) {
    const footer = target.closest("[data-chat-composer-footer]");
    for (const control of footer?.querySelectorAll(rightActionSelector) ?? []) {
      const { left, width, height } = control.getBoundingClientRect();
      if (
        left >= rect.right &&
        left <= point.x &&
        width > 0 &&
        height > 0 &&
        getComputedStyle(control).visibility === "visible"
      ) {
        return false;
      }
    }
  }
  return true;
}

function hasPointerCoordinates(event: DragEvent<HTMLElement>): boolean {
  return event.clientX !== 0 || event.clientY !== 0;
}

function resolveForgivingAssignTarget(
  column: HTMLElement,
  event: DragEvent<HTMLElement>,
): HTMLElement | null {
  if (!hasPointerCoordinates(event)) return null;
  const point = { x: event.clientX, y: event.clientY };
  for (const target of column.querySelectorAll<HTMLElement>(assignTargetSelector)) {
    if (
      target.closest(chatColumnSelector) === column &&
      assignCallbacksByElement.has(target) &&
      isPointInWorkstreamAssignZone(target, point)
    ) {
      return target;
    }
  }
  return null;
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

function setPaneOver(target: HTMLElement | null) {
  if (target === paneOver) return;
  paneOver?.removeAttribute(paneOverAttribute);
  target?.setAttribute(paneOverAttribute, "");
  paneOver = target;
}

export function finishWorkstreamReferenceDrag() {
  activeDrag = null;
  setOver(null);
  setAssignOver(null);
  setPaneOver(null);
  document.documentElement.removeAttribute(dragMarkerAttribute);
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
  document.documentElement.setAttribute(dragMarkerAttribute, "");
}

function resolveAssignTarget(event: DragEvent<HTMLDivElement>): HTMLElement | null {
  const target =
    event.target instanceof Element
      ? event.target.closest<HTMLElement>(assignTargetSelector)
      : null;
  return target && target.closest(chatColumnSelector) === event.currentTarget
    ? target
    : resolveForgivingAssignTarget(event.currentTarget, event);
}

/**
 * Whether the pointer is on a surface that opens the dragged Workstream in a pop-out, such as a
 * pop-out's transcript. The composer is the exception: even nested in such a surface it keeps the
 * Workstream as a link in the draft, as it does everywhere else.
 */
function isInsidePaneTarget(target: EventTarget | null) {
  return (
    target instanceof Element &&
    target.closest(`[${paneTargetAttribute}]`) !== null &&
    target.closest(composerFormSelector) === null
  );
}

export function workstreamReferenceDropHandlers(insert: (reference: WorkstreamReference) => void) {
  const accepts = (event: DragEvent<HTMLDivElement>) =>
    activeDrag?.source.isConnected &&
    event.dataTransfer.types.includes(workstreamDragType) &&
    event.target instanceof Element &&
    event.target.closest(chatColumnSelector) === event.currentTarget;

  return {
    onDragOverCapture(event: DragEvent<HTMLDivElement>) {
      if (!accepts(event)) return;
      if (isInsidePaneTarget(event.target)) {
        setOver(null);
        setAssignOver(null);
        return;
      }
      const assignTarget = resolveAssignTarget(event);
      if (assignTarget !== null) {
        handleAssignDragOver(assignTarget, assignCallbacksByElement.get(assignTarget), event);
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
      if (isInsidePaneTarget(event.target)) {
        setOver(null);
        return;
      }
      const assignTarget = resolveAssignTarget(event);
      if (assignTarget !== null) {
        handleAssignDrop(assignCallbacksByElement.get(assignTarget), event);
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
  mode = "footer",
  canDrop,
  assign,
}: WorkstreamAssignDropCallbacks & { mode?: AssignDropMode }) {
  const callbacks: WorkstreamAssignDropCallbacks = { canDrop, assign };
  return {
    [assignTargetAttribute]: mode,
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
        isPointInWorkstreamAssignZone(event.currentTarget, {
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

/**
 * Props that make an element a place to drop a dragged Workstream so that a pop-out slot opens it.
 * The drag must be one this renderer started, like every other Workstream drop. The element is
 * marked so the chat column's link-inserting capture handlers step aside for it, and it is labelled
 * for the pane drop outline.
 */
export function workstreamPaneDropHandlers({
  label,
  onDrop,
}: {
  label: string;
  onDrop: (reference: WorkstreamReference) => void;
}) {
  const accepts = (event: DragEvent<HTMLElement>) =>
    activeDrag?.source.isConnected === true &&
    event.dataTransfer.types.includes(workstreamDragType) &&
    !(event.target instanceof Element && event.target.closest(composerFormSelector));
  return {
    [paneTargetAttribute]: "",
    [paneLabelAttribute]: label,
    onDragOver(event: DragEvent<HTMLElement>) {
      if (!accepts(event)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
      setPaneOver(event.currentTarget);
    },
    onDragLeave(event: DragEvent<HTMLElement>) {
      if (paneOver !== event.currentTarget) return;
      if (event.relatedTarget instanceof Node && paneOver.contains(event.relatedTarget)) return;
      setPaneOver(null);
    },
    onDrop(event: DragEvent<HTMLElement>) {
      if (!accepts(event) || !activeDrag) return;
      if (event.dataTransfer.getData(workstreamDragType) !== activeDrag.id) return;
      event.preventDefault();
      event.stopPropagation();
      const { reference } = activeDrag;
      finishWorkstreamReferenceDrag();
      onDrop(reference);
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
