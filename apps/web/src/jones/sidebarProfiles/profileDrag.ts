import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../rpc/atomRegistry";

const paneTargetAttribute = "data-profile-pane-drop";
const paneOverAttribute = "data-profile-pane-over";
/** Only a circle carried off its row shows the floating pill and outlines gutters. */
const dragMarkerAttribute = "data-profile-drag";
/** How far, in CSS pixels, the pointer may stray from the thin row and still be reordering it. */
const ROW_MARGIN = 40;

const paneDrops = new WeakMap<HTMLElement, (profileId: string) => void>();

interface Point {
  readonly x: number;
  readonly y: number;
}

/** The profile carried off its row and where the pointer is, or null while it only reorders. */
export const profileDragGhostAtom = Atom.make<(Point & { readonly profileId: string }) | null>(
  null,
).pipe(Atom.keepAlive);

export function profilePaneDropProps(label: string) {
  return { [paneTargetAttribute]: "", "data-jones-profile-drop-label": label };
}

/** The element also needs `profilePaneDropProps`, which stop marking it once it takes no drops. */
export function registerProfilePaneDrop(
  element: HTMLElement,
  onDrop: (profileId: string) => void,
): void {
  paneDrops.set(element, onDrop);
}

/** A composer inside a pane is not part of its drop surface, as for threads and Workstreams. */
function findPaneTarget({ x, y }: Point): HTMLElement | null {
  const hit = document.elementFromPoint(x, y);
  if (!hit || hit.closest('[data-chat-composer-form="true"]')) return null;
  return hit.closest<HTMLElement>(`[${paneTargetAttribute}]`);
}

/**
 * Follows a circle that dnd-kit is dragging, whose own motion is held to its row, so it can also be
 * dropped on a pop-out pane. Returns the function that ends the drag. That one reports whether the
 * circle was released off its row, where the release is not a reorder.
 */
export function startProfileDrag(profileId: string, row: HTMLElement): (drop: boolean) => boolean {
  let carried = false;
  let over: HTMLElement | null = null;
  const setOver = (target: HTMLElement | null) => {
    if (target === over) return;
    over?.removeAttribute(paneOverAttribute);
    target?.setAttribute(paneOverAttribute, "");
    over = target;
  };
  const follow = (event: PointerEvent) => {
    const point = { x: event.clientX, y: event.clientY };
    const { left, right, top, bottom } = row.getBoundingClientRect();
    // A gutter can start within the margin, so being over a pane always counts as leaving the row.
    const target = findPaneTarget(point);
    carried =
      target !== null ||
      point.x < left - ROW_MARGIN ||
      point.x > right + ROW_MARGIN ||
      point.y < top - ROW_MARGIN ||
      point.y > bottom + ROW_MARGIN;
    document.documentElement.toggleAttribute(dragMarkerAttribute, carried);
    setOver(target);
    appAtomRegistry.set(profileDragGhostAtom, carried ? { ...point, profileId } : null);
  };
  // Captured on the window, so a release updates the point before dnd-kit ends the drag.
  window.addEventListener("pointermove", follow, true);
  window.addEventListener("pointerup", follow, true);
  return (drop) => {
    window.removeEventListener("pointermove", follow, true);
    window.removeEventListener("pointerup", follow, true);
    const target = over;
    setOver(null);
    document.documentElement.removeAttribute(dragMarkerAttribute);
    appAtomRegistry.set(profileDragGhostAtom, null);
    if (drop && target) paneDrops.get(target)?.(profileId);
    return carried;
  };
}
