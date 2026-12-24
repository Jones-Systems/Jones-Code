import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useRightPanelStore } from "../../rightPanelStore";
import { parseRemoteFileHref } from "./remoteFileLink";

/** Opens a workspace path, or a `t3-file://` link to another computer, in the side panel. */
export function openFileLinkInPanel(
  threadRef: ScopedThreadRef,
  target: string,
  line: number | undefined,
): void {
  const panels = useRightPanelStore.getState();
  if (parseRemoteFileHref(target)) panels.openRemoteFile(threadRef, target);
  else panels.openFile(threadRef, target, line);
}
