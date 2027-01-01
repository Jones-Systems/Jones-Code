/**
 * Keys a delivered notification by environment and request id, so two requests in one run never
 * share a key and resolving one closes exactly its notification. A state without a request id
 * falls back to the run and status it was observed in.
 */
export function deliveredNotificationKey(input: {
  readonly environmentId: string;
  readonly requestId: string | null;
  readonly runId: string | null;
  readonly status: string;
}): string {
  return input.requestId !== null
    ? `${input.environmentId}:${input.requestId}`
    : `${input.runId ?? ""}:${input.status}`;
}

/** An OS notification handle the registry can close. */
export interface ClosableNotification {
  close(): void;
}

/**
 * Retains the desktop notification shown for each delivered key so it can be closed the moment its
 * request resolves, from any surface. Showing a second notification under the same key replaces
 * the first; the replaced one is closed so it does not linger in the notification center. `meta`
 * is whatever the caller needs to decide later which notifications to close (its thread, say).
 */
export function createNotificationHandleRegistry<N extends ClosableNotification, M = undefined>() {
  const handles = new Map<string, { readonly notification: N; readonly meta: M }>();
  return {
    retain(key: string, notification: N, meta: M): void {
      const existing = handles.get(key);
      if (existing !== undefined && existing.notification !== notification) {
        existing.notification.close();
      }
      handles.set(key, { notification, meta });
    },
    /** Closes and forgets the notification for `key`; returns whether there was one. */
    close(key: string): boolean {
      const entry = handles.get(key);
      if (entry === undefined) return false;
      handles.delete(key);
      entry.notification.close();
      return true;
    },
    /** Closes every notification the predicate selects. Returns how many were closed. */
    closeWhere(shouldClose: (key: string, meta: M) => boolean): number {
      let closed = 0;
      for (const [key, entry] of handles) {
        if (!shouldClose(key, entry.meta)) continue;
        handles.delete(key);
        entry.notification.close();
        closed += 1;
      }
      return closed;
    },
    /** Forgets a notification that already closed, unless a newer one took its key. */
    forget(key: string, notification: N): boolean {
      if (handles.get(key)?.notification !== notification) return false;
      return handles.delete(key);
    },
    entries: () => handles.entries(),
    get: (key: string) => handles.get(key),
    has: (key: string): boolean => handles.has(key),
    size: (): number => handles.size,
  };
}

/** Keys whose request ids a thread observation moved off, so their notifications can close. */
export function resolvedRequestKeys(input: {
  readonly environmentId: string;
  readonly priorRequestId: string | null | undefined;
  readonly nextRequestId: string | null;
}): ReadonlyArray<string> {
  const { environmentId, priorRequestId, nextRequestId } = input;
  if (priorRequestId === null || priorRequestId === undefined) return [];
  if (priorRequestId === nextRequestId) return [];
  return [`${environmentId}:${priorRequestId}`];
}
