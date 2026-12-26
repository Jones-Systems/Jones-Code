import { use, useLayoutEffect, useState, type RefObject } from "react";

import {
  BackgroundThreadContext,
  HiddenThreadContext,
} from "../../components/chat/backgroundThread";
import { useSidebar } from "../../components/ui/sidebar";
import { observeResize } from "../../lib/observeResize";
import { useFocusModeLayout } from "./FocusModeLayoutContext";

/**
 * How far the main workspace sits in from each window edge, as CSS lengths on the document
 * element. Overlays fixed to the window, such as toasts and the input-request dock, add them to
 * their own insets so they stay over the main panel instead of shifting over a right panel,
 * gutter, or sidebar. Unset means 0.
 */
export const MAIN_LEFT_INSET_PROPERTY = "--jones-main-left-inset";
export const MAIN_RIGHT_INSET_PROPERTY = "--jones-main-right-inset";

export interface MainWorkspaceInsets {
  readonly left: number;
  readonly right: number;
}

/**
 * Named sources that may publish a distance from a window edge to the main panel:
 * Focus Mode's gutters or the left sidebar.
 */
export type MainWorkspaceInsetSource = "focus-mode" | "sidebar";

type MainWorkspaceInsetKey = MainWorkspaceInsetSource | symbol;

// Each source (or per-instance panel owner) keeps its own share, expressed as distance from the
// window edge. Taking the maximum per side keeps overlapping regions (such as Focus Mode's right
// gutter and a right panel occupying it) from double-counting while still respecting stacked
// panels (such as an inline right panel inside Focus Mode's core).
const shares = new Map<MainWorkspaceInsetKey, MainWorkspaceInsets>();

function writeProperty(name: string, value: number): void {
  const style = document.documentElement.style;
  const next = value > 0 ? `${value}px` : "";
  if (style.getPropertyValue(name) === next) return;
  if (next) style.setProperty(name, next);
  else style.removeProperty(name);
}

function setMainWorkspaceInsetsByKey(
  key: MainWorkspaceInsetKey,
  insets: MainWorkspaceInsets | null,
): void {
  if (insets === null || (insets.left <= 0 && insets.right <= 0)) shares.delete(key);
  else shares.set(key, insets);
  let left = 0;
  let right = 0;
  for (const share of shares.values()) {
    left = Math.max(left, share.left);
    right = Math.max(right, share.right);
  }
  writeProperty(MAIN_LEFT_INSET_PROPERTY, left);
  writeProperty(MAIN_RIGHT_INSET_PROPERTY, right);
}

export function setMainWorkspaceInsets(
  source: MainWorkspaceInsetSource,
  insets: MainWorkspaceInsets | null,
): void {
  setMainWorkspaceInsetsByKey(source, insets);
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

/**
 * Publishes the left sidebar's inset from the window's left edge while visible on desktop,
 * so narrow main panels cap fixed overlays without letting them overlap the sidebar.
 */
export function useSidebarWorkspaceInset({
  showSidebar,
  sidebarWidth,
}: {
  readonly showSidebar: boolean;
  readonly sidebarWidth: number;
}): void {
  const { isMobile, open } = useSidebar();
  const { coreLeft } = useFocusModeLayout();
  const left = showSidebar && !isMobile && open ? coreLeft + sidebarWidth : 0;
  useMainWorkspaceInsets("sidebar", left > 0 ? { left, right: 0 } : null);
}

/**
 * Tracks an inline right panel's left edge in viewport coordinates so fixed overlays stay inside
 * the main panel beside it — including during live resize drags, open/close transitions, and when
 * combined with Focus Mode gutters.
 */
export function useInlineRightPanelWorkspaceInset(
  hostRef: RefObject<HTMLElement | null>,
  options: {
    readonly enabled: boolean;
  },
): void {
  const background = use(BackgroundThreadContext);
  const hidden = use(HiddenThreadContext);
  const active = options.enabled && !background && !hidden;
  const [owner] = useState(() => Symbol("inline-right-panel"));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the mounted right panel and its row so fixed overlays track its left edge before paint and across resize drags
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!active || !host) {
      setMainWorkspaceInsetsByKey(owner, null);
      return;
    }

    const measure = () => {
      const rect = host.getBoundingClientRect();
      // Collapsed panels, display:none ancestors, or panels flush with the left edge (no sibling
      // main panel) contribute no inset. A collapsed panel is 0px wide but keeps its 1px border-l,
      // so subtract the borders from the box already measured: the panel's own sizing avoids
      // clientWidth reads, and under half a pixel matches clientWidth's rounding to 0.
      const style = window.getComputedStyle(host);
      const innerWidth =
        rect.width -
        (Number.parseFloat(style.borderLeftWidth) || 0) -
        (Number.parseFloat(style.borderRightWidth) || 0);
      if (innerWidth < 0.5 || rect.height <= 0 || rect.left <= 0) {
        setMainWorkspaceInsetsByKey(owner, null);
        return;
      }
      const right = Math.max(0, window.innerWidth - rect.left);
      setMainWorkspaceInsetsByKey(owner, right > 0 ? { left: 0, right } : null);
    };

    // Writing root inset properties synchronously inside a ResizeObserver callback can resize
    // portalled overlays (such as Base UI toasts) shallower in the DOM during the same delivery
    // pass, so coalesce observer updates into one animation frame while measuring mount/enable
    // synchronously before paint.
    let frame = 0;
    const scheduleMeasure = () => {
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };

    measure();
    const stopHost = observeResize(host, scheduleMeasure);
    const stopParent = host.parentElement
      ? observeResize(host.parentElement, scheduleMeasure)
      : undefined;
    window.addEventListener("resize", scheduleMeasure);
    return () => {
      if (frame !== 0) window.cancelAnimationFrame(frame);
      stopHost();
      stopParent?.();
      window.removeEventListener("resize", scheduleMeasure);
      setMainWorkspaceInsetsByKey(owner, null);
    };
  }, [active, hostRef, owner]);
}
