import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";

import {
  browserMiniPlayerSource,
  previewMiniPlayerSourceThreadRef,
  usePreviewMiniPlayerStore,
} from "../../previewMiniPlayerStore";
import { readThreadPreviewState, setActivePreviewTab } from "../../previewStateStore";
import {
  openPanelInPlace,
  selectActiveRightPanelSurface,
  useRightPanelStore,
} from "../../rightPanelStore";

/** The chats that float one of this thread's browser tabs: its own, a side chat's host, a parent. */
export function floatHostsOf(threadRef: ScopedThreadRef): ReadonlyArray<ScopedThreadRef> {
  return Object.entries(usePreviewMiniPlayerStore.getState().byThreadKey).flatMap(
    ([hostKey, { source }]) => {
      const hostRef = parseScopedThreadKey(hostKey);
      return hostRef !== null &&
        source.kind === "browser" &&
        scopedThreadKey(previewMiniPlayerSourceThreadRef(hostRef, source)) ===
          scopedThreadKey(threadRef)
        ? [hostRef]
        : [];
    },
  );
}

/** Puts a popup in the panel or float that shows the tab it came from. False when none does. */
export function showPopupWhereOpenerIs(
  threadRef: ScopedThreadRef,
  popup: PreviewSessionSnapshot,
): boolean {
  if (popup.openerTabId === undefined) return false;
  if (
    popup.privateSignIn !== true &&
    readThreadPreviewState(threadRef).sessions[popup.openerTabId]?.privateSignIn === true
  ) {
    return false;
  }
  let shown = false;
  const active = selectActiveRightPanelSurface(
    useRightPanelStore.getState().byThreadKey,
    threadRef,
  );
  if (active?.kind === "preview" && active.resourceId === popup.openerTabId) {
    openPanelInPlace(() => useRightPanelStore.getState().openBrowser(threadRef, popup.tabId));
    setActivePreviewTab(threadRef, popup.tabId);
    shown = true;
  }
  const floats = usePreviewMiniPlayerStore.getState();
  for (const hostRef of floatHostsOf(threadRef)) {
    const source = floats.byThreadKey[scopedThreadKey(hostRef)]?.source;
    if (source?.kind !== "browser" || source.tabId !== popup.openerTabId) continue;
    floats.open(hostRef, browserMiniPlayerSource(popup.tabId, source.threadId));
    shown = true;
  }
  return shown;
}
