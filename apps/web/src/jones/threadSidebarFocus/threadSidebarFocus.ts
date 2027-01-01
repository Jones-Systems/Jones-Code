import { useLayoutEffect } from "react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useStableCallback } from "~/hooks/useStableCallback";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { workstreamsController } from "~/state/workstreamsPersonalController";

import { draftThreadProfiles, listedThreadProfileId } from "../sidebarProfiles/filter";
import {
  readActiveSidebarProfile,
  readSidebarProfiles,
  selectSidebarProfile,
  sidebarProfileSwitchAtom,
} from "../sidebarProfiles/state";

type FocusListener = (threadRef: ScopedThreadRef) => void;
type WorkstreamThreadRevealListener = (threadKey: string) => void;

const focusListeners = new Set<FocusListener>();
const workstreamThreadRevealListeners = new Set<WorkstreamThreadRevealListener>();

export function requestThreadSidebarFocus(threadRef: ScopedThreadRef): void {
  for (const listener of focusListeners) {
    listener(threadRef);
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the listener must belong to the interactive pane in the same commit that removes inert
  useLayoutEffect(() => {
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

function profileContainingThread(threadRef: ScopedThreadRef): string | null {
  const profiles = readSidebarProfiles();
  const workstreams = appAtomRegistry.get(workstreamsController.state);
  const drafts = draftThreadProfiles(
    profiles,
    useComposerDraftStore.getState().draftThreadsByThreadKey,
  );
  return listedThreadProfileId(profiles, workstreams, drafts, {
    environmentId: threadRef.environmentId,
    id: threadRef.threadId,
  });
}

function interactiveSidebarRoot(profileId: string | null): ParentNode | null {
  const pane = document.querySelector<HTMLElement>("[data-profile-pane]:not([inert])");
  if (pane === null) return document.querySelector("[data-profile-pane]") ? null : document;
  return pane.dataset.profilePane === (profileId ?? "") && !pane.hasAttribute("data-profile-search")
    ? pane
    : null;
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
const PROFILE_PANE_WAIT_MS = 1_000;
const MAX_REVEAL_FRAMES = 16;

export function useThreadSidebarReveal(options: {
  readonly openSidebar: () => void;
  readonly clearSearch: () => void;
  readonly snoozedWorkstreamIdForThread?: ((threadKey: string) => string | null) | undefined;
  readonly expandSnoozedShelf?: (() => void) | undefined;
}): void {
  const prepareSidebar = useStableCallback(() => {
    options.openSidebar();
    options.clearSearch();
  });
  const expandForThread = useStableCallback((threadKey: string): string | null => {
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
  useLayoutEffect(() => {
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

    const reveal = (threadRef: ScopedThreadRef) => {
      clearPendingFrame();
      clearHighlight();

      const threadKey = scopedThreadKey(threadRef);
      const selectedId = readActiveSidebarProfile()?.id ?? null;
      const profileId = selectedId === null ? null : profileContainingThread(threadRef);
      if (profileId !== selectedId) selectSidebarProfile(profileId);
      const switchSequence = appAtomRegistry.get(sidebarProfileSwitchAtom).sequence;
      prepareSidebar();

      const nextFrame = (run: () => void) => {
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          if (appAtomRegistry.get(sidebarProfileSwitchAtom).sequence === switchSequence) run();
        });
      };

      // A prepared pane can appear before React makes it interactive and mounts its reveal listener.
      const paneDeadline = performance.now() + PROFILE_PANE_WAIT_MS;
      const waitForPane = () => {
        if (performance.now() >= paneDeadline) return;
        if (interactiveSidebarRoot(profileId) === null) {
          nextFrame(waitForPane);
          return;
        }

        const snoozedWorkstreamId = expandForThread(threadKey);
        let remainingFrames = MAX_REVEAL_FRAMES;
        const attempt = () => {
          const root = interactiveSidebarRoot(profileId);
          if (root === null) return;
          const target = findThreadSidebarTarget(root, threadKey, snoozedWorkstreamId);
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
          remainingFrames -= 1;
          if (remainingFrames > 0) nextFrame(attempt);
        };
        nextFrame(attempt);
      };

      nextFrame(waitForPane);
    };

    const unsubscribe = subscribeThreadSidebarFocus(reveal);
    return () => {
      unsubscribe();
      clearPendingFrame();
      clearHighlight();
    };
  }, [prepareSidebar, expandForThread]);
}
