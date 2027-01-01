import { useSyncExternalStore } from "react";

export type WorkstreamInsertion = {
  beforeId: string | null;
  afterId: string | null;
  profileId: string | null;
};

/**
 * Holds the drop position outside React state. It changes many times a second while a drag
 * scrolls the sidebar, and only the lines should render for that, not every Workstream and thread.
 */
export function createWorkstreamInsertionStore() {
  let current: WorkstreamInsertion | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set(next: WorkstreamInsertion | null) {
      if (
        current?.beforeId === next?.beforeId &&
        current?.afterId === next?.afterId &&
        current?.profileId === next?.profileId
      )
        return;
      current = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The line above the Workstream `afterId`, or below the last one when it is null. */
export function WorkstreamInsertionLine({
  store,
  afterId,
  profileId = null,
}: {
  store: ReturnType<typeof createWorkstreamInsertionStore>;
  afterId: string | null;
  profileId?: string | null;
}) {
  // With no insertion this compares undefined, which matches neither an id nor null.
  const visible = useSyncExternalStore(store.subscribe, () => {
    const insertion = store.get();
    return insertion?.afterId === afterId && insertion.profileId === profileId;
  });
  return visible ? (
    <div
      aria-hidden
      data-workstream-insertion
      className={`pointer-events-none absolute inset-x-0 ${afterId === null ? "bottom-0" : "top-0"} z-10 h-0.5 bg-primary forced-colors:bg-[Highlight]`}
    />
  ) : null;
}
