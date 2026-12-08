import { useLayoutEffect } from "react";

/**
 * How far the main workspace sits in from each window edge, as CSS lengths on the document
 * element. Overlays fixed to the window, such as toasts and the input-request dock, add them to
 * their own insets so they stay over the main chat instead of a pop-out beside it. Unset means 0.
 */
export const MAIN_LEFT_INSET_PROPERTY = "--jones-main-left-inset";
export const MAIN_RIGHT_INSET_PROPERTY = "--jones-main-right-inset";

export interface MainWorkspaceInsets {
  readonly left: number;
  readonly right: number;
}

/** What may publish an inset: Focus Mode's gutters, or the dock beside a windowed chat. */
export type MainWorkspaceInsetSource = "focus-mode" | "windowed-popout-dock";

// Each source keeps its own share, so one withdrawing never clears another's. Focus Mode and the
// dock never cover the window at once; taking the larger share keeps a stale one from adding up.
const shares = new Map<MainWorkspaceInsetSource, MainWorkspaceInsets>();

function writeProperty(name: string, value: number): void {
  const style = document.documentElement.style;
  if (value > 0) style.setProperty(name, `${value}px`);
  else style.removeProperty(name);
}

export function setMainWorkspaceInsets(
  source: MainWorkspaceInsetSource,
  insets: MainWorkspaceInsets | null,
): void {
  if (insets === null || (insets.left <= 0 && insets.right <= 0)) shares.delete(source);
  else shares.set(source, insets);
  let left = 0;
  let right = 0;
  for (const share of shares.values()) {
    left = Math.max(left, share.left);
    right = Math.max(right, share.right);
  }
  writeProperty(MAIN_LEFT_INSET_PROPERTY, left);
  writeProperty(MAIN_RIGHT_INSET_PROPERTY, right);
}

/** Publishes `source`'s insets while mounted, and withdraws them on unmount. */
export function useMainWorkspaceInsets(
  source: MainWorkspaceInsetSource,
  insets: MainWorkspaceInsets | null,
): void {
  const left = insets?.left ?? 0;
  const right = insets?.right ?? 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the workspace insets to the document before paint, so fixed overlays move with the layout; cleanup withdraws this source's share
  useLayoutEffect(() => {
    setMainWorkspaceInsets(source, { left, right });
    return () => setMainWorkspaceInsets(source, null);
  }, [source, left, right]);
}
