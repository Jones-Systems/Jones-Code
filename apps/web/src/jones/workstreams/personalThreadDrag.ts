import { copySidebarAppearanceScope } from "../sidebarAppearance/useSidebarAppearanceHost";
import {
  parseScopedThreadKey,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useThreadSelectionStore } from "../../threadSelectionStore";

export function readThreadDragKeys(grabbedKey: string): readonly string[] {
  const { selectedThreadKeys } = useThreadSelectionStore.getState();
  return selectedThreadKeys.has(grabbedKey) ? [...selectedThreadKeys] : [grabbedKey];
}

export function personalThreadDragKeys(thread: EnvironmentThreadShell): readonly string[] {
  return readThreadDragKeys(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)));
}

export function personalThreadContextRefs(thread: EnvironmentThreadShell) {
  return personalThreadDragKeys(thread).flatMap((candidate) => {
    const selectedRef = parseScopedThreadKey(candidate);
    return selectedRef ? [selectedRef] : [];
  });
}

export function resolvePersonalThreadDragSlot({
  ghostTop,
  listContentTop,
  rows,
  rowGap,
  sameGroup,
  sourceIndex,
  sameSlotBeforeKey,
}: {
  ghostTop: number;
  listContentTop: number;
  rows: readonly {
    key: string;
    height: number;
    leadingSpace?: number;
    positionable: boolean;
    /** Only the slot ahead of this row belongs to it, as with a pin and an unpinned card. */
    beforeOnly?: boolean;
  }[];
  rowGap: number;
  sameGroup: boolean;
  sourceIndex: number;
  sameSlotBeforeKey?: string | undefined;
}): { neighborKey: string; after: boolean } | null {
  // Pack without the source or preview gap so neither can shift the thresholds.
  let cursor = listContentTop;
  let slot = 0;
  for (const row of rows) {
    cursor += row.leadingSpace ?? 0;
    if (ghostTop <= cursor + row.height / 2) break;
    slot += 1;
    cursor += row.height + rowGap;
  }

  const prev = rows[slot - 1];
  const next = rows[slot];
  if (sameGroup && slot === sourceIndex) {
    return next?.positionable && next.key === sameSlotBeforeKey
      ? { neighborKey: next.key, after: false }
      : null;
  }
  if (sameGroup && sourceIndex >= 0 && slot < sourceIndex && next?.positionable)
    return { neighborKey: next.key, after: false };
  if (next?.positionable && next.beforeOnly) return { neighborKey: next.key, after: false };
  if (prev?.positionable && !prev.beforeOnly) return { neighborKey: prev.key, after: true };
  if (next?.positionable) return { neighborKey: next.key, after: false };
  return null;
}

export interface PersonalThreadDragRect {
  top: number;
  bottom: number;
  height: number;
}

export function liftPersonalThreadCard(
  source: HTMLElement,
  origin: { x: number; y: number },
  { followPointer = false } = {},
) {
  const rect = source.getBoundingClientRect();
  const view = document.createElement("div");
  view.dataset.personalThreadDrag = "";
  copySidebarAppearanceScope(source, view);
  view.setAttribute("aria-hidden", "true");
  view.inert = true;
  // Match the pinned row's lifted surface while retaining the rendered title card.
  view.className =
    "pointer-events-none fixed left-0 top-0 z-[100] rounded-md bg-sidebar bg-linear-to-b from-sidebar-row-active to-sidebar-row-active text-sidebar-foreground shadow-lg";
  view.style.width = `${rect.width}px`;
  const card = source.cloneNode(true) as HTMLElement;
  for (const node of [card, ...card.querySelectorAll<HTMLElement>("*")]) {
    node.removeAttribute("id");
    node.removeAttribute("data-personal-thread");
    node.removeAttribute("data-thread-item");
    node.removeAttribute("data-sidebar-row");
    node.style.setProperty("pointer-events", "none", "important");
  }
  view.append(card);
  document.body.append(view);
  const opacity = source.style.opacity;
  if (!followPointer) {
    source.style.opacity = "0.3";
    source.dataset.personalThreadDragSource = "";
  }
  const rectAt = (point: { x: number; y: number }): PersonalThreadDragRect => {
    const top = followPointer ? point.y + 12 : rect.top + point.y - origin.y;
    return { top, bottom: top + rect.height, height: rect.height };
  };
  const move = (point: { x: number; y: number }) => {
    const x = followPointer ? point.x + 12 : rect.left;
    view.style.transform = `translate3d(${x}px, ${rectAt(point).top}px, 0)`;
  };
  move(origin);
  return {
    move,
    rectAt,
    setVisible: (visible: boolean) => {
      view.hidden = !visible;
    },
    dispose: () => {
      view.remove();
      if (!followPointer) {
        source.style.opacity = opacity;
        delete source.dataset.personalThreadDragSource;
      }
    },
  };
}
