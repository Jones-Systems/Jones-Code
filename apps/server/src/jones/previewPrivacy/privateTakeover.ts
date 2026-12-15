import type { PreviewAutomationStatus } from "@t3tools/contracts";

import { BrowserControlInterrupted } from "../../preview/SessionControl.ts";

/**
 * Tabs a person signs in on. Agents may read only their id and control; every other
 * operation is refused and recordings drop their frames. Only the person's release or the tab
 * closing ends it. Keyed by thread and tab, so a reconnecting desktop page stays private.
 */
export class PrivateTakeovers {
  private readonly keys = new Set<string>();

  isPrivate(key: string) {
    return this.keys.has(key);
  }

  enter(key: string) {
    const entered = !this.keys.has(key);
    this.keys.add(key);
    return entered;
  }

  /** Only a person's release of control or the tab closing may call this. */
  end(key: string) {
    return this.keys.delete(key);
  }

  /** Refuses every agent operation on a private tab except reading its status and closing it. */
  assertAgentMayUse(key: string) {
    if (this.keys.has(key))
      throw new BrowserControlInterrupted({
        message: "The user is signing in privately on this tab.",
        reason: "privateTakeover",
      });
  }

  /**
   * What an agent may see of a status: a private tab keeps its id, visibility, loading flag,
   * control and the agent's own recording state. Its address, title, dialogs, file pickers,
   * downloads, viewport and load errors are dropped, here and in every caller's `tabs`.
   */
  redact(
    status: PreviewAutomationStatus,
    keyOf: (tabId: string) => string,
  ): PreviewAutomationStatus {
    if (this.keys.size === 0) return status;
    const tabs = status.tabs?.map((entry) =>
      this.keys.has(keyOf(entry.tabId))
        ? { ...entry, url: null, owner: "human" as const, privacyMode: "private" as const }
        : entry,
    );
    if (status.tabId === null || !this.keys.has(keyOf(status.tabId)))
      return tabs === undefined ? status : { ...status, tabs };
    return {
      available: status.available,
      visible: status.visible,
      ...(status.notVisibleReason === undefined
        ? {}
        : { notVisibleReason: status.notVisibleReason }),
      tabId: status.tabId,
      url: null,
      title: null,
      loading: status.loading,
      privacyMode: "private",
      ...(status.recording === undefined ? {} : { recording: status.recording }),
      ...(status.control === undefined
        ? {}
        : { control: { ...status.control, owner: "human" as const } }),
      ...(tabs === undefined ? {} : { tabs }),
      ...(status.profiles === undefined ? {} : { profiles: status.profiles }),
      ...(status.defaultProfileId === undefined
        ? {}
        : { defaultProfileId: status.defaultProfileId }),
    };
  }
}
