import type { SwitchDirection } from "./state";

export interface SidebarSwipeTarget {
  /** Moves the list with the fingers; in CSS pixels up to the switch threshold, null when it ends. */
  readonly follow: (direction: SwitchDirection, distance: number | null) => void;
  readonly step: (direction: SwitchDirection) => void;
}

let registered: { readonly root: Element; readonly target: SidebarSwipeTarget } | null = null;

export function registerSidebarSwipe(root: Element, target: SidebarSwipeTarget): () => void {
  const entry = { root, target };
  registered = entry;
  return () => {
    if (registered === entry) registered = null;
  };
}

/** The profile switcher when a swipe is over the thread sidebar and there are profiles. */
export function sidebarSwipeTarget(path: readonly EventTarget[]): SidebarSwipeTarget | null {
  return registered && path.includes(registered.root) ? registered.target : null;
}

/** The pointer can leave the row while a circle is being dragged. */
export function isDraggingSidebarProfile(): boolean {
  return !!registered?.root.querySelector("[data-sidebar-profile-dragging]");
}
