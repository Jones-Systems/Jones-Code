/**
 * Requests the user hid from the notification stack. Hiding is client-local and only affects the
 * stack: the request stays live and pending in its thread, where it can still be answered. An
 * entry is forgotten once the server no longer reports the request as pending, so a request that
 * later comes back (a new request has a new id) is never hidden by an old decision.
 */

export function dismissedNotificationKey(environmentId: string, requestId: string): string {
  return `${environmentId}:${requestId}`;
}

/** The slice of `Storage` the store uses; any read or write may throw and is then ignored. */
export interface DismissedNotificationsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const DISMISSED_NOTIFICATIONS_STORAGE_KEY = "jones.attentionNotifications.dismissed.v1";

/** Bounds the persisted list so a long-lived install cannot grow it without limit. */
const MAX_PERSISTED_ENTRIES = 500;

function defaultStorage(): DismissedNotificationsStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function decode(raw: string | null): Map<string, number> {
  const entries = new Map<string, number>();
  if (raw === null) return entries;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return entries;
    const stored = (parsed as { entries?: unknown }).entries;
    if (typeof stored !== "object" || stored === null) return entries;
    for (const [key, dismissedAt] of Object.entries(stored)) {
      if (typeof dismissedAt === "number" && Number.isFinite(dismissedAt)) {
        entries.set(key, dismissedAt);
      }
    }
  } catch {
    // Unreadable state is treated as empty; the next write replaces it.
  }
  return entries;
}

export interface DismissedNotificationsStore {
  has(key: string): boolean;
  dismiss(key: string): void;
  restore(key: string): void;
  /** Forgets dismissals for requests that are no longer pending. */
  prune(pendingKeys: ReadonlySet<string>): void;
  keys(): ReadonlySet<string>;
  subscribe(listener: () => void): () => void;
  version(): number;
  /** Re-reads storage, for a `storage` event from another window. */
  reload(): void;
  dispose(): void;
}

export function createDismissedNotificationsStore(
  options: {
    readonly storage?: DismissedNotificationsStorage | null;
    readonly now?: () => number;
    /** Subscribes to changes made by other windows; returns its unsubscribe. */
    readonly listenForExternalChanges?: (onChange: () => void) => () => void;
  } = {},
): DismissedNotificationsStore {
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const now = options.now ?? Date.now;
  const listeners = new Set<() => void>();
  let version = 0;
  let entries = new Map<string, number>();
  try {
    entries = decode(storage?.getItem(DISMISSED_NOTIFICATIONS_STORAGE_KEY) ?? null);
  } catch {
    entries = new Map();
  }

  const emit = () => {
    version += 1;
    for (const listener of listeners) listener();
  };
  const persist = () => {
    if (storage === null) return;
    const newest = [...entries].sort((a, b) => b[1] - a[1]).slice(0, MAX_PERSISTED_ENTRIES);
    try {
      storage.setItem(
        DISMISSED_NOTIFICATIONS_STORAGE_KEY,
        JSON.stringify({ version: 1, entries: Object.fromEntries(newest) }),
      );
    } catch {
      // Quota or privacy mode: dismissals then last for this window only.
    }
  };
  const reload = () => {
    try {
      entries = decode(storage?.getItem(DISMISSED_NOTIFICATIONS_STORAGE_KEY) ?? null);
    } catch {
      return;
    }
    emit();
  };
  const stopExternal = options.listenForExternalChanges?.(reload) ?? (() => {});

  return {
    has: (key) => entries.has(key),
    dismiss: (key) => {
      if (entries.has(key)) return;
      entries = new Map(entries).set(key, now());
      persist();
      emit();
    },
    restore: (key) => {
      if (!entries.has(key)) return;
      const next = new Map(entries);
      next.delete(key);
      entries = next;
      persist();
      emit();
    },
    prune: (pendingKeys) => {
      const stale = [...entries.keys()].filter((key) => !pendingKeys.has(key));
      if (stale.length === 0) return;
      const next = new Map(entries);
      for (const key of stale) next.delete(key);
      entries = next;
      persist();
      emit();
    },
    keys: () => new Set(entries.keys()),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    version: () => version,
    reload,
    dispose: () => {
      stopExternal();
      listeners.clear();
    },
  };
}
