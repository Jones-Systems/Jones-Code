import { useEffect } from "react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useStableCallback } from "~/hooks/useStableCallback";

type FocusListener = (threadKey: string) => void;
type WorkstreamThreadRevealListener = (threadKey: string) => void;

const focusListeners = new Set<FocusListener>();
const workstreamThreadRevealListeners = new Set<WorkstreamThreadRevealListener>();

export function requestThreadSidebarFocus(threadRef: ScopedThreadRef): void {
  const threadKey = scopedThreadKey(threadRef);
  for (const listener of focusListeners) {
    listener(threadKey);
  }
}

function subscribeThreadSidebarFocus(listener: FocusListener): () => void {
  focusListeners.add(listener);
  return () => {
    focusListeners.delete(listener);
  };
}

export function useRegisterWorkstreamThreadReveal(
  reveal: (threadKey: string) => void,
  enabled = true,
): void {
  const onReveal = useStableCallback(reveal);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the mounted workstream thread reveal callback with the module listener registry until unmount
  useEffect(() => {
    if (!enabled) return;
    const listener: WorkstreamThreadRevealListener = (threadKey) => onReveal(threadKey);
    workstreamThreadRevealListeners.add(listener);
    return () => {
      workstreamThreadRevealListeners.delete(listener);
    };
  }, [onReveal, enabled]);
}

function escapeAttributeValue(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/["\\]/g, "\\$&");
}

function isVisibleElement(element: HTMLElement | null): element is HTMLElement {
  return element !== null && element.isConnected && element.getClientRects().length > 0;
}

function findThreadSidebarTarget(
  root: ParentNode,
  threadKey: string,
  snoozedWorkstreamId: string | null,
): HTMLElement | null {
  const escaped = escapeAttributeValue(threadKey);
  const row =
    root.querySelector<HTMLElement>(`[data-sidebar-row="${escaped}"]`) ??
    root.querySelector<HTMLElement>(`[data-thread-item="${escaped}"]`);
  if (isVisibleElement(row)) return row;
  if (snoozedWorkstreamId !== null) {
    const escapedWorkstream = escapeAttributeValue(snoozedWorkstreamId);
    const snoozedRow = root.querySelector<HTMLElement>(
      `[data-snoozed-workstream-id="${escapedWorkstream}"]`,
    );
    if (isVisibleElement(snoozedRow)) return snoozedRow;
  }
  return null;
}

const HIGHLIGHT_ATTRIBUTE = "data-thread-focus-highlight";
const HIGHLIGHT_DURATION_MS = 1600;
const MAX_REVEAL_FRAMES = 16;

export function useThreadSidebarReveal(options: {
  readonly openSidebar: () => void;
  readonly clearSearch: () => void;
  readonly snoozedWorkstreamIdForThread?: ((threadKey: string) => string | null) | undefined;
  readonly expandSnoozedShelf?: (() => void) | undefined;
}): void {
  const prepareReveal = useStableCallback((threadKey: string): string | null => {
    options.openSidebar();
    options.clearSearch();
    for (const revealWorkstreamThread of workstreamThreadRevealListeners) {
      revealWorkstreamThread(threadKey);
    }
    const snoozedWorkstreamId = options.snoozedWorkstreamIdForThread?.(threadKey) ?? null;
    if (snoozedWorkstreamId !== null) {
      options.expandSnoozedShelf?.();
    }
    return snoozedWorkstreamId;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes the mounted sidebar to thread focus requests and owns DOM scroll/highlight timers until unmount
  useEffect(() => {
    let rafId: number | null = null;
    let highlightTimer: number | null = null;
    let highlightedElement: HTMLElement | null = null;

    const clearPendingFrame = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const clearHighlight = () => {
      if (highlightTimer !== null) {
        window.clearTimeout(highlightTimer);
        highlightTimer = null;
      }
      if (highlightedElement !== null) {
        highlightedElement.removeAttribute(HIGHLIGHT_ATTRIBUTE);
        highlightedElement = null;
      }
    };

    const reveal = (threadKey: string) => {
      clearPendingFrame();
      clearHighlight();
      const snoozedWorkstreamId = prepareReveal(threadKey);

      let remainingFrames = MAX_REVEAL_FRAMES;
      const attempt = () => {
        rafId = null;
        const target = findThreadSidebarTarget(
          document.querySelector("[data-profile-pane]:not([inert])") ?? document,
          threadKey,
          snoozedWorkstreamId,
        );
        if (target) {
          const reducedMotion =
            typeof window.matchMedia === "function" &&
            window.matchMedia("(prefers-reduced-motion: reduce)").matches;
          target.scrollIntoView({
            block: "center",
            inline: "nearest",
            behavior: reducedMotion ? "auto" : "smooth",
          });
          target.setAttribute(HIGHLIGHT_ATTRIBUTE, "true");
          highlightedElement = target;
          highlightTimer = window.setTimeout(clearHighlight, HIGHLIGHT_DURATION_MS);
          return;
        }
        if (remainingFrames <= 0) return;
        remainingFrames -= 1;
        rafId = window.requestAnimationFrame(attempt);
      };

      rafId = window.requestAnimationFrame(attempt);
    };

    const unsubscribe = subscribeThreadSidebarFocus(reveal);
    return () => {
      unsubscribe();
      clearPendingFrame();
      clearHighlight();
    };
  }, [prepareReveal]);
}
