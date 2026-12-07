import { workstreamContextRecord } from "@t3tools/shared/composerContextReferences";
import type { DragEvent } from "react";
import { useComposerDraftStore, type ComposerThreadTarget } from "../../composerDraftStore";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { workstreamContextReference } from "../../lib/composerContextRecords";

export const workstreamDragType = "application/x-jones-workstream";
const overAttribute = "data-workstream-reference-over";

export interface WorkstreamReference {
  readonly id: string;
  readonly name: string;
}

let activeDrag: { source: HTMLElement; id: string; reference: WorkstreamReference } | null = null;
let over: HTMLElement | null = null;

function setOver(target: HTMLElement | null) {
  if (target === over) return;
  over?.removeAttribute(overAttribute);
  target?.setAttribute(overAttribute, "");
  over = target;
}

export function finishWorkstreamReferenceDrag() {
  activeDrag = null;
  setOver(null);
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

export function workstreamReferenceDropHandlers(insert: (reference: WorkstreamReference) => void) {
  const accepts = (event: DragEvent<HTMLDivElement>) =>
    activeDrag?.source.isConnected &&
    event.dataTransfer.types.includes(workstreamDragType) &&
    event.target instanceof Element &&
    event.target.closest("[data-chat-column]") === event.currentTarget;

  return {
    onDragOverCapture(event: DragEvent<HTMLDivElement>) {
      if (!accepts(event)) return;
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
      if (event.dataTransfer.getData(workstreamDragType) !== activeDrag.id) return;
      event.preventDefault();
      event.stopPropagation();
      const { reference } = activeDrag;
      finishWorkstreamReferenceDrag();
      insert(reference);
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
