import { workstreamContextRecord } from "@t3tools/shared/composerContextReferences";
import type { DragEvent } from "react";
import { useComposerDraftStore, type ComposerThreadTarget } from "../../composerDraftStore";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { workstreamContextReference } from "../../lib/composerContextRecords";

export const workstreamDragType = "application/x-jones-workstream";
const overAttribute = "data-workstream-reference-over";
const assignTargetAttribute = "data-workstream-assign-drop-target";
const assignOverAttribute = "data-workstream-assign-over";
/** Marks a surface where a dragged Workstream opens in a pop-out slot instead of becoming a link. */
const paneTargetAttribute = "data-workstream-pane-drop";
const paneOverAttribute = "data-workstream-pane-over";
const paneLabelAttribute = "data-jones-workstream-drop-label";
/** Set on the document for as long as a Workstream is being dragged, so styles can outline gutters. */
const dragMarkerAttribute = "data-workstream-drag";
const composerFormSelector = '[data-chat-composer-form="true"]';

export interface WorkstreamReference {
  readonly id: string;
  readonly name: string;
}

let activeDrag: { source: HTMLElement; id: string; reference: WorkstreamReference } | null = null;
let over: HTMLElement | null = null;
let assignOver: HTMLElement | null = null;
let paneOver: HTMLElement | null = null;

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

function isInsideAssignTarget(target: EventTarget | null) {
  return target instanceof Element && target.closest(`[${assignTargetAttribute}]`) !== null;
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
    event.target.closest("[data-chat-column]") === event.currentTarget;

  return {
    onDragOverCapture(event: DragEvent<HTMLDivElement>) {
      if (!accepts(event)) return;
      if (isInsideAssignTarget(event.target) || isInsidePaneTarget(event.target)) {
        setOver(null);
        return;
      }
      setAssignOver(null);
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "copy";
      setOver(event.currentTarget);
    },
    onDragLeaveCapture(event: DragEvent<HTMLDivElement>) {
      if (over !== event.currentTarget) return;
      if (event.relatedTarget instanceof Node && over.contains(event.relatedTarget)) return;
      setOver(null);
    },
    onDropCapture(event: DragEvent<HTMLDivElement>) {
      if (!accepts(event) || !activeDrag) return;
      if (isInsideAssignTarget(event.target) || isInsidePaneTarget(event.target)) {
        setOver(null);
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
  return {
    [assignTargetAttribute]: "",
    onDragOver(event: DragEvent<HTMLElement>) {
      if (!activeDrag?.source.isConnected || !event.dataTransfer.types.includes(workstreamDragType))
        return;
      setOver(null);
      if (!canDrop(activeDrag.reference)) {
        setAssignOver(null);
        event.stopPropagation();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
      setAssignOver(event.currentTarget);
    },
    onDragLeave(event: DragEvent<HTMLElement>) {
      if (assignOver !== event.currentTarget) return;
      if (event.relatedTarget instanceof Node && assignOver.contains(event.relatedTarget)) return;
      setAssignOver(null);
    },
    onDrop(event: DragEvent<HTMLElement>) {
      if (!activeDrag?.source.isConnected || !event.dataTransfer.types.includes(workstreamDragType))
        return;
      if (event.dataTransfer.getData(workstreamDragType) !== activeDrag.id) return;
      event.preventDefault();
      event.stopPropagation();
      const { reference } = activeDrag;
      const eligible = canDrop(reference);
      finishWorkstreamReferenceDrag();
      if (eligible) assign(reference);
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
