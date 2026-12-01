import type { PullRequestChecksState, ThreadPullRequestLink } from "@t3tools/contracts";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";

export interface ThreadPullRequestCiStatus {
  readonly state: PullRequestChecksState | "unknown";
  readonly label: string;
  readonly syncedAt: string | null;
}

export function resolveThreadPullRequestCiStatus(
  links: ReadonlyArray<ThreadPullRequestLink>,
): ThreadPullRequestCiStatus | null {
  const open = visibleThreadPullRequests(links).filter(
    (link) => link.snapshot === null || link.snapshot.state === "open",
  );
  const watched = open.filter((link) => link.watch !== undefined);
  const applicable = watched.length > 0 ? watched : open;
  if (applicable.length === 0) return null;

  const states = applicable.map((link) => link.snapshot?.checksState ?? "unknown");
  const state = states.includes("failing")
    ? "failing"
    : states.includes("pending")
      ? "pending"
      : states.includes("unknown")
        ? "unknown"
        : "passing";
  const scope = `${applicable.length} ${watched.length > 0 ? "watched " : ""}open pull ${applicable.length === 1 ? "request" : "requests"}`;
  const syncedAt = applicable.reduce<string | null>((oldest, link) => {
    const synced = link.snapshot?.syncedAt;
    if (!synced) return oldest;
    return oldest === null || Date.parse(synced) < Date.parse(oldest) ? synced : oldest;
  }, null);
  return {
    state,
    label: `CI ${state === "unknown" ? "status unavailable" : state} for ${scope} (saved snapshots)`,
    syncedAt,
  };
}
