import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";

import {
  dockFloatingPreviewInPanel,
  isHiddenFromPanel,
} from "../../components/preview/agentOpenedPreviews";
import {
  previewStateAtom,
  readThreadPreviewState,
  setActivePreviewTab,
  type ThreadPreviewState,
} from "../../previewStateStore";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readEnvironmentSupportsServerBrowser } from "../../state/entities";

const LIST_WAIT_MS = 2_000;

const newest = (sessions: ReadonlyArray<PreviewSessionSnapshot>) =>
  sessions.toSorted((left, right) => left.updatedAt.localeCompare(right.updatedAt)).at(-1) ?? null;

/** The browser tab an agent used last in this thread, shown or not. One that waits for a person wins. */
export const latestAgentTab = (state: ThreadPreviewState): PreviewSessionSnapshot | null => {
  const tabs = Object.values(state.sessions).filter(
    (session) => session.automationOwner !== undefined && !state.closingTabIds.has(session.tabId),
  );
  return newest(tabs.filter((session) => session.privateSignIn)) ?? newest(tabs);
};

/** The latest tab an agent keeps in the background that the thread's panel does not hold yet. */
function backgroundAgentTabId(
  state: ThreadPreviewState,
  panelTabIds: ReadonlySet<string>,
): string | null {
  const hidden = Object.values(state.sessions).filter(
    (session) =>
      isHiddenFromPanel(session, new Set()) &&
      !state.closingTabIds.has(session.tabId) &&
      !panelTabIds.has(session.tabId),
  );
  return newest(hidden)?.tabId ?? null;
}

/** Calls back once the thread's first list of tabs is in, or after a short wait without it. */
function whenTabsListed(threadRef: ScopedThreadRef, action: () => void): void {
  const listed = () => readThreadPreviewState(threadRef).listLoaded;
  if (!readEnvironmentSupportsServerBrowser(threadRef.environmentId) || listed()) return action();
  const finish = () => {
    clearTimeout(timer);
    unsubscribe();
    action();
  };
  const unsubscribe = appAtomRegistry.subscribe(
    previewStateAtom(scopedThreadKey(threadRef)),
    (state) => {
      if (state.listLoaded) finish();
    },
  );
  const timer = setTimeout(finish, LIST_WAIT_MS);
}

/**
 * Answers a press on Browser: shows the tab an agent works in behind the scenes, page and all,
 * and only opens a blank one when there is none. A second press then opens a blank tab.
 */
export function showBackgroundAgentTabOr(threadRef: ScopedThreadRef, openBlank: () => void): void {
  whenTabsListed(threadRef, () => {
    const { surfaces } = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      threadRef,
    );
    const tabId = backgroundAgentTabId(
      readThreadPreviewState(threadRef),
      new Set(
        surfaces.flatMap((surface) =>
          surface.kind === "preview" && surface.resourceId ? [surface.resourceId] : [],
        ),
      ),
    );
    if (tabId === null) return openBlank();
    useRightPanelStore.getState().openBrowser(threadRef, tabId);
    setActivePreviewTab(threadRef, tabId);
    dockFloatingPreviewInPanel(threadRef);
  });
}
