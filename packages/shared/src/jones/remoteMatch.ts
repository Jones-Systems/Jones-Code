interface RemoteMatchItem {
  readonly type: string;
  readonly origin?: string | undefined;
  readonly driver?: string | null | undefined;
  readonly childThreadId?: string | null | undefined;
  readonly remoteChild?: unknown;
  readonly progress?: string | undefined;
}

/**
 * A task sent to a linked computer that no thread there is matched to yet. A launch held for the
 * owner's approval there has its own reason, so it is not one.
 */
export const awaitsRemoteMatch = (item: RemoteMatchItem): boolean =>
  item.type === "subagent" &&
  item.origin === "app_owned" &&
  item.driver === "remote" &&
  item.childThreadId == null &&
  item.remoteChild === undefined &&
  item.progress?.startsWith("Awaiting owner approval in ") !== true;
