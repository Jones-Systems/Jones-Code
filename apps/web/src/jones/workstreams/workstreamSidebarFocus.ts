import { useEffect, useRef } from "react";

type FocusListener = (workstreamId: string) => void;
type NamedRevealListener = () => void;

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

export function useRegisterNamedWorkstreamsReveal(reveal: () => void): void {
  const revealRef = useRef(reveal);
  useEffect(() => {
    revealRef.current = reveal;
  });
  useEffect(() => {
    const listener: NamedRevealListener = () => revealRef.current();
    namedRevealListeners.add(listener);
    return () => {
      namedRevealListeners.delete(listener);
    };
  }, []);
}

function escapeAttributeValue(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/["\\]/g, "\\$&");
}

function findWorkstreamSidebarTarget(root: ParentNode, workstreamId: string): HTMLElement | null {
  const escaped = escapeAttributeValue(workstreamId);
  return (
    root.querySelector<HTMLElement>(
      `[data-workstream-group-slot="${escaped}"] [data-workstream-header]`,
    ) ?? root.querySelector<HTMLElement>(`[data-snoozed-workstream-id="${escaped}"]`)
  );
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
  const optionsRef = useRef(options);
  useEffect(() => {
    optionsRef.current = options;
  });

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
      optionsRef.current.openSidebar();
      optionsRef.current.clearSearch();
      if (optionsRef.current.isSnoozedWorkstream(workstreamId)) {
        optionsRef.current.expandSnoozedShelf();
      } else {
        for (const showNamed of namedRevealListeners) {
          showNamed();
        }
      }

      let remainingFrames = MAX_REVEAL_FRAMES;
      const attempt = () => {
        rafId = null;
        const target = findWorkstreamSidebarTarget(document, workstreamId);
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
  }, []);
}
