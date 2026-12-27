import type { PreviewEvent, PreviewSessionSnapshot } from "@t3tools/contracts/preview";

type Snapshot = PreviewSessionSnapshot;
type Audience = string | null | undefined;

const hidden = (snapshot: Snapshot): Snapshot => ({
  ...snapshot,
  privateSignIn: true,
  navStatus: { _tag: "Idle" },
  canGoBack: false,
  canGoForward: false,
});

/** Undefined is public, null is an unclaimed handoff. Session IDs stay off the wire. */
export function viewerMetadata(
  owner: (snapshot: Snapshot) => Audience,
  epoch: (snapshot: Snapshot) => symbol | undefined,
) {
  // Resizes, claims and reveals copy a snapshot but keep its navigation object.
  // Its source must never be reassigned to the next person who takes the tab.
  const sources = new WeakMap<Snapshot["navStatus"], symbol>();
  const expired = (snapshot: Snapshot) => {
    const source = sources.get(snapshot.navStatus);
    return source !== undefined && source !== epoch(snapshot);
  };
  const current = (snapshot: Snapshot) => (expired(snapshot) ? hidden(snapshot) : snapshot);
  const audience = (snapshot: Snapshot) => {
    const current = owner(snapshot);
    return current === undefined && snapshot.privateSignIn ? null : current;
  };
  // The browser needs the real events. Retain their audience until every subscriber
  // has drained its queue, including failures which have no snapshot of their own.
  const queued = new WeakMap<PreviewEvent, { snapshot: Snapshot; allowed: Audience }>();
  return {
    current,
    snapshotFor(original: Snapshot, viewer?: string) {
      const snapshot = current(original);
      if (viewer === undefined) return snapshot;
      const allowed = audience(snapshot);
      return allowed === undefined || allowed === viewer ? snapshot : hidden(snapshot);
    },
    classify(event: PreviewEvent, snapshot: Snapshot) {
      const source = epoch(snapshot);
      if (source && !sources.has(snapshot.navStatus)) sources.set(snapshot.navStatus, source);
      queued.set(event, { snapshot, allowed: audience(snapshot) });
      return event;
    },
    eventFor(event: PreviewEvent, viewer: string): PreviewEvent {
      if (event.type === "closed") return event;
      const entry = queued.get(event)!;
      const current = owner(entry.snapshot);
      if (
        !expired(entry.snapshot) &&
        (entry.allowed === undefined || entry.allowed === viewer) &&
        (current === undefined || current === viewer)
      )
        return event;
      const { threadId, tabId, createdAt, revision, serverEpoch } = event;
      return {
        threadId,
        tabId,
        createdAt,
        revision,
        serverEpoch,
        type: event.type === "failed" ? "navigated" : event.type,
        snapshot: hidden(entry.snapshot),
      };
    },
  };
}
