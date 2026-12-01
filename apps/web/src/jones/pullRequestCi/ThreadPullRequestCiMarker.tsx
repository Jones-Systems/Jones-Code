import { pullRequestChecksStatePresentation } from "~/components/pullRequest/pullRequestPresentation";
import type { ThreadPullRequestCiStatus } from "./threadPullRequestCi";

export function ThreadPullRequestCiMarker({ status }: { status: ThreadPullRequestCiStatus | null }) {
  if (status === null) return null;
  const tone =
    status.state === "unknown"
      ? "text-muted-foreground"
      : pullRequestChecksStatePresentation(status.state).toneClassName;
  return (
    <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full bg-current ${tone}`} />
  );
}

const snapshotTime = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "America/New_York",
  timeZoneName: "short",
});

export function ThreadPullRequestCiSummary({ status }: { status: ThreadPullRequestCiStatus | null }) {
  if (status === null) return null;
  return (
    <p className="mb-1 text-xs text-muted-foreground">
      {status.label}
      {status.syncedAt ? (
        <>
          {" · Snapshot from "}
          <time dateTime={status.syncedAt}>{snapshotTime.format(new Date(status.syncedAt))}</time>
        </>
      ) : null}
    </p>
  );
}
