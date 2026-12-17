import { describe, expect, it } from "@effect/vitest";

import {
  DISMISSED_NOTIFICATIONS_STORAGE_KEY,
  createDismissedNotificationsStore,
  dismissedNotificationKey,
  type DismissedNotificationsStorage,
} from "./dismissedNotificationsStore.ts";

function memoryStorage(initial?: string): DismissedNotificationsStorage & {
  readonly raw: () => string | null;
} {
  let value: string | null = initial ?? null;
  return {
    getItem: () => value,
    setItem: (_key, next) => {
      value = next;
    },
    raw: () => value,
  };
}

const KEY = dismissedNotificationKey("env-1", "req-1");

describe("dismissed notifications store", () => {
  it("keys by environment and request, not by thread", () => {
    expect(KEY).toBe("env-1:req-1");
  });

  it("hides a request from the stack and restores it", () => {
    const store = createDismissedNotificationsStore({ storage: null });
    expect(store.has(KEY)).toBe(false);
    store.dismiss(KEY);
    expect(store.has(KEY)).toBe(true);
    store.restore(KEY);
    expect(store.has(KEY)).toBe(false);
    store.dispose();
  });

  it("persists dismissals and reads them back in a new store", () => {
    const storage = memoryStorage();
    const first = createDismissedNotificationsStore({ storage, now: () => 1234 });
    first.dismiss(KEY);
    expect(JSON.parse(storage.raw()!)).toEqual({ version: 1, entries: { [KEY]: 1234 } });
    const second = createDismissedNotificationsStore({ storage });
    expect(second.has(KEY)).toBe(true);
    first.dispose();
    second.dispose();
  });

  it("forgets a dismissal once the request is no longer pending, keeping the rest", () => {
    const storage = memoryStorage();
    const store = createDismissedNotificationsStore({ storage });
    const stillPending = dismissedNotificationKey("env-1", "req-2");
    store.dismiss(KEY);
    store.dismiss(stillPending);
    store.prune(new Set([stillPending]));
    expect(store.has(KEY)).toBe(false);
    expect(store.has(stillPending)).toBe(true);
    expect(Object.keys(JSON.parse(storage.raw()!).entries)).toEqual([stillPending]);
    store.dispose();
  });

  it("does not notify or write for a no-op", () => {
    const storage = memoryStorage();
    const store = createDismissedNotificationsStore({ storage });
    let calls = 0;
    store.subscribe(() => (calls += 1));
    store.restore(KEY);
    store.prune(new Set());
    expect(calls).toBe(0);
    expect(storage.raw()).toBeNull();
    store.dismiss(KEY);
    store.dismiss(KEY);
    expect(calls).toBe(1);
    store.dispose();
  });

  it("falls back to this window's memory when storage throws or holds garbage", () => {
    const throwing: DismissedNotificationsStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    const store = createDismissedNotificationsStore({ storage: throwing });
    expect(() => store.dismiss(KEY)).not.toThrow();
    expect(store.has(KEY)).toBe(true);
    const garbage = createDismissedNotificationsStore({ storage: memoryStorage("{not json") });
    expect(garbage.keys().size).toBe(0);
    store.dispose();
    garbage.dispose();
  });

  it("re-reads storage when another window changes it", () => {
    const storage = memoryStorage();
    let notifyExternal: () => void = () => {};
    const store = createDismissedNotificationsStore({
      storage,
      listenForExternalChanges: (onChange) => {
        notifyExternal = onChange;
        return () => {};
      },
    });
    let calls = 0;
    store.subscribe(() => (calls += 1));
    storage.setItem(
      DISMISSED_NOTIFICATIONS_STORAGE_KEY,
      JSON.stringify({ version: 1, entries: { [KEY]: 5 } }),
    );
    notifyExternal();
    expect(store.has(KEY)).toBe(true);
    expect(calls).toBe(1);
    store.dispose();
  });
});
