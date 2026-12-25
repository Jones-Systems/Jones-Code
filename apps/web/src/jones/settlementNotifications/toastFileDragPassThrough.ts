const FILE_DRAG_ATTRIBUTE = "data-file-drag";

/** Toast content turns pointer events back on for itself, so its descendants need the override. */
export const toastFileDragPassThroughClassName =
  "data-file-drag:pointer-events-none data-file-drag:**:pointer-events-none!";

/**
 * Ref for the toast viewport. Toasts draw outside the chat, so a file dragged over one would miss
 * the chat's drop target underneath. The viewport is marked while files are dragged over its
 * window, and its toasts then let the drag through.
 */
export function passFileDragsThroughToasts(viewport: HTMLElement | null) {
  const view = viewport?.ownerDocument.defaultView;
  if (!viewport || !view) return;

  const end = () => {
    viewport.removeAttribute(FILE_DRAG_ATTRIBUTE);
    view.removeEventListener("drop", end, true);
    view.removeEventListener("dragend", end, true);
    view.removeEventListener("dragleave", onDragLeave, true);
    view.removeEventListener("pointermove", end, true);
    view.removeEventListener("pointerdown", end, true);
  };
  const onDragLeave = (event: DragEvent) => {
    // Only leaving the window, or cancelling there, has no element to go to.
    if (event.relatedTarget === null) end();
  };
  const onDrag = (event: DragEvent) => {
    if (viewport.hasAttribute(FILE_DRAG_ATTRIBUTE)) return;
    if (!event.dataTransfer?.types.includes("Files")) return;
    viewport.setAttribute(FILE_DRAG_ATTRIBUTE, "");
    view.addEventListener("drop", end, true);
    view.addEventListener("dragend", end, true);
    view.addEventListener("dragleave", onDragLeave, true);
    // An OS drag may end without any of those. Pointers are silent during a drag, so the next
    // pointer event proves that it is over.
    view.addEventListener("pointermove", end, true);
    view.addEventListener("pointerdown", end, true);
  };
  // `dragover` repeats, so a mark cleared too early comes back.
  view.addEventListener("dragenter", onDrag, true);
  view.addEventListener("dragover", onDrag, true);
  return () => {
    end();
    view.removeEventListener("dragenter", onDrag, true);
    view.removeEventListener("dragover", onDrag, true);
  };
}
