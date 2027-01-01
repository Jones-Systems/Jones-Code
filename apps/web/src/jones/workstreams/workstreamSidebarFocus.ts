import { useEffect } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";

type FocusListener = (workstreamId: string) => void;
type NamedRevealListener = (workstreamId: string) => void;

const focusListeners = new Set<FocusListener>();
const namedRevealListeners = new Set<NamedRevealListener>();

export function requestWorkstreamSidebarFocus(workstreamId: string): void {
  for (const listener of focusListeners) {
    listener(workstreamId);
  }
}

function subscribeWorkstreamSidebarFocus(listener: FocusListener): () => void {
  focusListeners.add(listener);
  return () => {
    focusListeners.delete(listener);
  };
}

export function useRegisterNamedWorkstreamsReveal(
  reveal: NamedRevealListener,
  enabled = true,
): void {
  const onReveal = useStableCallback(reveal);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the mounted named-workstreams reveal callback with the module listener registry until unmount
  useEffect(() => {
    if (!enabled) return;
    const listener: NamedRevealListener = (workstreamId) => onReveal(workstreamId);
    namedRevealListeners.add(listener);
    return () => {
      namedRevealListeners.delete(listener);
    };
  }, [onReveal, enabled]);
}

function escapeAttributeValue(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/["\\]/g, "\\$&");
}

export function workstreamSidebarButtonSelector(workstreamId: string): string {
  const escaped = escapeAttributeValue(workstreamId);
  return `[data-workstream-group-slot="${escaped}"] [data-workstream-header] button, [data-snoozed-workstream-id="${escaped}"] button`;
}

function findWorkstreamSidebarTarget(root: ParentNode, workstreamId: string): HTMLElement | null {
  const escaped = escapeAttributeValue(workstreamId);
  // Focus Mode gutters also render a Workstream card; keep sidebar focus inside the main sidebar.
  const headers = root.querySelectorAll<HTMLElement>(
    `[data-workstream-group-slot="${escaped}"] [data-workstream-header]`,
  );
  for (const header of headers) {
    if (header.closest("[data-jones-popout-workstream-sidebar]") === null) {
      return header;
    }
  }
  return root.querySelector<HTMLElement>(`[data-snoozed-workstream-id="${escaped}"]`);
}

const HIGHLIGHT_ATTRIBUTE = "data-workstream-focus-highlight";
const HIGHLIGHT_DURATION_MS = 1600;
const MAX_REVEAL_FRAMES = 16;

export function useWorkstreamSidebarReveal(options: {
  readonly openSidebar: () => void;
  readonly clearSearch: () => void;
  readonly isSnoozedWorkstream: (workstreamId: string) => boolean;
  readonly expandSnoozedShelf: () => void;
}): void {
  const prepareReveal = useStableCallback((workstreamId: string) => {
    options.openSidebar();
    options.clearSearch();
    if (options.isSnoozedWorkstream(workstreamId)) {
      options.expandSnoozedShelf();
    } else {
      for (const showNamed of namedRevealListeners) {
        showNamed(workstreamId);
      }
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes the mounted sidebar to focus requests and owns DOM scroll/highlight timers until unmount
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

    const reveal = (workstreamId: string) => {
      clearPendingFrame();
      clearHighlight();
      prepareReveal(workstreamId);

      let remainingFrames = MAX_REVEAL_FRAMES;
      const attempt = () => {
        rafId = null;
        const target = findWorkstreamSidebarTarget(
          document.querySelector("[data-profile-pane]:not([inert])") ?? document,
          workstreamId,
        );
        if (target && target.isConnected && target.getClientRects().length > 0) {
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

    const unsubscribe = subscribeWorkstreamSidebarFocus(reveal);
    return () => {
      unsubscribe();
      clearPendingFrame();
      clearHighlight();
    };
  }, [prepareReveal]);
}
