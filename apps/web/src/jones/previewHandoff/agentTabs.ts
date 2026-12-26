import { getMessages, msg } from "gt-react";
import { toastManager } from "../../components/ui/toast";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";

import {
  dockFloatingPreviewInPanel,
  isHiddenFromPanel,
} from "../../components/preview/agentOpenedPreviews";
import {
  reconcilePreviewServerSessions,
  readThreadPreviewState,
  setActivePreviewTab,
  type ThreadPreviewState,
} from "../../previewStateStore";
import {
  selectThreadRightPanelState,
  startPanelOpen,
  useRightPanelStore,
} from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readEnvironmentSupportsServerBrowser } from "../../state/entities";
import { previewEnvironment } from "../../state/preview";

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

/**
 * Answers a press on Browser: shows the tab an agent works in behind the scenes, page and all,
 * and only opens a blank one when there is none. A second press then opens a blank tab.
 */
export async function showBackgroundAgentTabOr(
  threadRef: ScopedThreadRef,
  openBlank: () => void,
): Promise<void> {
  const openPanel = startPanelOpen();
  let unavailable = false;
  if (readEnvironmentSupportsServerBrowser(threadRef.environmentId)) {
    // A mounted list can predate the agent's tab. Reconcile by epoch and revision, just as live sync does.
    const list = previewEnvironment.list({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });
    // A waiting initial request may have started before the agent opened the page.
    // Invalidate it as well. The normal query helper otherwise joins the in-flight request.
    appAtomRegistry.refresh(list);
    const result = await executeAtomQuery(appAtomRegistry, list, {
      signal: AbortSignal.timeout(5000),
    });
    if (result._tag === "Success") reconcilePreviewServerSessions(threadRef, result.value);
    else unavailable = true;
  }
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
  if (tabId === null && unavailable) {
    const m = await getMessages();
    toastManager.add({
      type: "error",
      title: m(msg("Could not check the browser tabs. Try again.")),
    });
    return;
  }
  if (tabId === null) {
    openPanel(openBlank);
    return;
  }
  openPanel(() => useRightPanelStore.getState().openBrowser(threadRef, tabId));
  setActivePreviewTab(threadRef, tabId);
  dockFloatingPreviewInPanel(threadRef);
}
