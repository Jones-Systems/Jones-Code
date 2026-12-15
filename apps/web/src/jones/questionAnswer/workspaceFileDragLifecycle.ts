export function listenForWorkspaceFileDragEnd(clearDrag: () => void, view: Window = window) {
  // Nested reply/composer drops stop bubbling; OS file drags may never emit dragend.
  view.addEventListener("drop", clearDrag, true);
  view.addEventListener("dragend", clearDrag);
  return () => {
    view.removeEventListener("drop", clearDrag, true);
    view.removeEventListener("dragend", clearDrag);
  };
}
