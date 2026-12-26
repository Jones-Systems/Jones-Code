import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  createSettlementNotificationController,
  type SettlementEntry,
} from "@t3tools/client-runtime/jones/settlement-notifications";
import { createLocalStorageSettlementStore, SETTLEMENT_STORAGE_PREFIX } from "./localStorageStore";

class MemoryStorage implements Storage {
  private values = new Map<string, string>();
  get length() {
    return this.values.size;
  }
  clear() {
    this.values.clear();
  }
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  key(index: number) {
    return [...this.values.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
}
const events = new EventTarget() as unknown as Window;
const entry = (id: string, settledAtMs = 1): SettlementEntry => ({
  id: `env:${id}:${settledAtMs}`,
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make(id),
  title: id,
  settledAtMs,
  detectedAtMs: 2,
  threadGone: false,
});
const inbox = (entries: SettlementEntry[], acknowledged: string[] = []) =>
  JSON.stringify({ version: 1, entries, acknowledged });

describe("settlement localStorage persistence", () => {
  it("retains project bullets after an old tab overwrites the entry and both tabs reload", async () => {
    const storage = new MemoryStorage();
    const rich = {
      ...entry("a"),
      projectRemaining: ["Finish the separate slice", "Review the follow-up"],
    };
    await createLocalStorageSettlementStore(() => storage, events).saveInbox(inbox([rich]));
    const overwriteFromOldTab = () =>
      storage.setItem(
        `${SETTLEMENT_STORAGE_PREFIX}entry.${encodeURIComponent(rich.id)}`,
        JSON.stringify({ version: 1, entry: entry("a") }),
      );
    overwriteFromOldTab();
    const reopened = createSettlementNotificationController({
      store: createLocalStorageSettlementStore(() => storage, events),
    });
    await reopened.hydrate();
    expect(reopened.getSnapshot().visible[0]?.projectRemaining).toEqual(rich.projectRemaining);
    reopened.dismiss([rich.id]);
    await reopened.flush();
    overwriteFromOldTab();
    const afterDismissal = createSettlementNotificationController({
      store: createLocalStorageSettlementStore(() => storage, events),
    });
    await afterDismissal.hydrate();
    expect(afterDismissal.getSnapshot().visible).toEqual([]);
  });

  it("retains an answer after an old tab overwrites the entry, and frees it once dismissed", async () => {
    const storage = new MemoryStorage();
    const answered = { ...entry("a"), answer: "Yes.\n\nBoth hosts are covered." };
    const store = createLocalStorageSettlementStore(() => storage, events);
    await store.saveInbox(inbox([answered]));
    storage.setItem(
      `${SETTLEMENT_STORAGE_PREFIX}entry.${encodeURIComponent(answered.id)}`,
      JSON.stringify({ version: 1, entry: entry("a") }),
    );
    const reopened = createSettlementNotificationController({ store });
    await reopened.hydrate();
    expect(reopened.getSnapshot().visible).toEqual([answered]);
    reopened.dismiss([answered.id]);
    await reopened.flush();
    const stored = Array.from({ length: storage.length }, (_, index) =>
      storage.getItem(storage.key(index)!),
    ).join();
    expect(stored).not.toContain("Both hosts");
    expect(JSON.parse((await store.loadInbox())!).acknowledged).toEqual([answered.id]);
  });

  it("keeps an unread answer when a later settlement of its thread is dismissed", async () => {
    const storage = new MemoryStorage();
    const store = createLocalStorageSettlementStore(() => storage, events);
    const answered = { ...entry("a", 1), answer: "Both hosts are covered." };
    const later = entry("a", 2);
    await store.saveInbox(inbox([answered, later]));
    await createLocalStorageSettlementStore(() => storage, events).saveInbox(
      inbox([answered, later], [later.id]),
    );
    const reopened = createSettlementNotificationController({
      store: createLocalStorageSettlementStore(() => storage, events),
    });
    await reopened.hydrate();
    expect(reopened.getSnapshot().visible).toEqual([answered]);
    reopened.dismiss([answered.id]);
    await reopened.flush();
    expect(JSON.parse((await store.loadInbox())!).acknowledged.toSorted()).toEqual([
      answered.id,
      later.id,
    ]);
    expect(reopened.getSnapshot().visible).toEqual([]);
  });

  it("ignores orphaned, mismatched, invalid, and future project records", async () => {
    const storage = new MemoryStorage();
    const store = createLocalStorageSettlementStore(() => storage, events);
    const existing = entry("existing");
    const orphan = entry("orphan");
    await store.saveInbox(inbox([existing]));
    storage.setItem(
      `${SETTLEMENT_STORAGE_PREFIX}projectRemaining.${encodeURIComponent(orphan.id)}`,
      JSON.stringify({ version: 1, id: orphan.id, projectRemaining: ["Orphan bullet"] }),
    );
    for (const record of [
      "{",
      JSON.stringify({ version: 1, id: orphan.id, projectRemaining: ["Wrong identity"] }),
      JSON.stringify({ version: 1, id: existing.id, projectRemaining: ["Two\nlines"] }),
      JSON.stringify({ version: 2, id: existing.id, projectRemaining: ["Future"] }),
    ]) {
      storage.setItem(
        `${SETTLEMENT_STORAGE_PREFIX}projectRemaining.${encodeURIComponent(existing.id)}`,
        record,
      );
      expect(JSON.parse((await store.loadInbox())!).entries).toEqual([existing]);
    }
  });

  it("preserves another tab's addition and acknowledgement across stale saves and reopen", async () => {
    const storage = new MemoryStorage();
    const first = createLocalStorageSettlementStore(() => storage, events);
    const second = createLocalStorageSettlementStore(() => storage, events);
    await first.saveInbox(inbox([entry("a")]));
    const stale = await second.loadInbox();
    await first.saveInbox(inbox([entry("a"), entry("b")], [entry("a").id]));
    await second.saveInbox(stale!);
    await second.saveInbox(inbox([entry("a"), entry("c")]));
    const reopened = createLocalStorageSettlementStore(() => storage, events);
    const saved = JSON.parse((await reopened.loadInbox())!);
    expect(saved.acknowledged).toEqual([entry("a").id]);
    expect(saved.entries.map((row: SettlementEntry) => row.threadId).sort()).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(
      saved.entries
        .filter((row: SettlementEntry) => !saved.acknowledged.includes(row.id))
        .map((row: SettlementEntry) => row.threadId)
        .sort(),
    ).toEqual(["b", "c"]);
  });

  it("survives interleaving within saveInbox without overwriting unrelated records", async () => {
    const storage = new MemoryStorage();
    const a = createLocalStorageSettlementStore(() => storage, events);
    const b = createLocalStorageSettlementStore(() => storage, events);
    const set = storage.setItem.bind(storage);
    let interleave = true;
    storage.setItem = (key, value) => {
      if (interleave) {
        interleave = false;
        b.saveInbox(inbox([entry("b")], [entry("a").id]));
      }
      set(key, value);
    };
    await a.saveInbox(inbox([entry("a")]));
    const saved = JSON.parse((await b.loadInbox())!);
    expect(saved.entries).toHaveLength(2);
    expect(saved.acknowledged).toEqual([entry("a").id]);
  });

  it("ignores corrupt and future-version records without discarding valid records", async () => {
    const storage = new MemoryStorage();
    const store = createLocalStorageSettlementStore(() => storage, events);
    storage.setItem(`${SETTLEMENT_STORAGE_PREFIX}entry.bad`, "{");
    storage.setItem(
      `${SETTLEMENT_STORAGE_PREFIX}entry.future`,
      JSON.stringify({ version: 2, entry: entry("future") }),
    );
    storage.setItem(`${SETTLEMENT_STORAGE_PREFIX}inbox`, "{broken");
    await store.saveInbox(inbox([entry("valid")]));
    expect(JSON.parse((await store.loadInbox())!).entries).toEqual([entry("valid")]);
  });

  it("reports unavailable storage to the controller instead of claiming a successful save", () => {
    const store = createLocalStorageSettlementStore(() => {
      throw new Error("blocked");
    }, events);
    expect(() => store.loadInbox()).toThrow("blocked");
    expect(() => store.saveInbox(inbox([entry("a")]))).toThrow("blocked");
  });

  it("does not evict pending entries or dismissal tombstones", async () => {
    const storage = new MemoryStorage();
    const store = createLocalStorageSettlementStore(() => storage, events);
    const pending = Array.from({ length: 2100 }, (_, index) => entry(`pending-${index}`));
    const dismissed = Array.from({ length: 2100 }, (_, index) => entry(`dismissed-${index}`));
    await store.saveInbox(
      inbox(
        [...pending, ...dismissed],
        dismissed.map((row) => row.id),
      ),
    );
    await store.saveInbox(inbox([]));
    const saved = JSON.parse((await store.loadInbox())!);
    expect(saved.entries).toHaveLength(2100);
    expect(saved.acknowledged).toHaveLength(2100);
  });

  it("keeps only the dismissal of a notice, including one saved by an earlier version", async () => {
    const storage = new MemoryStorage();
    const rich = { ...entry("a"), projectRemaining: ["Finish the separate slice"] };
    const suffix = encodeURIComponent(rich.id);
    storage.setItem(
      `${SETTLEMENT_STORAGE_PREFIX}entry.${suffix}`,
      JSON.stringify({ version: 1, entry: rich }),
    );
    storage.setItem(
      `${SETTLEMENT_STORAGE_PREFIX}projectRemaining.${suffix}`,
      JSON.stringify({ version: 1, id: rich.id, projectRemaining: rich.projectRemaining }),
    );
    storage.setItem(
      `${SETTLEMENT_STORAGE_PREFIX}ack.${suffix}`,
      JSON.stringify({ version: 1, id: rich.id }),
    );
    const open = () =>
      createSettlementNotificationController({
        store: createLocalStorageSettlementStore(() => storage, events),
      });
    const first = open();
    await first.hydrate();
    await first.flush();
    // The controller still holds the dismissed notice, so a later save must not write it back.
    first.dismiss([entry("b").id]);
    await first.flush();
    const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
    expect(keys.sort()).toEqual([
      `${SETTLEMENT_STORAGE_PREFIX}ack.${suffix}`,
      `${SETTLEMENT_STORAGE_PREFIX}ack.${encodeURIComponent(entry("b").id)}`,
    ]);
    const reopened = open();
    await reopened.hydrate();
    expect(reopened.getSnapshot().visible).toEqual([]);
  });

  it("does not bring back an older notice when a newer one for its thread is dismissed", async () => {
    const storage = new MemoryStorage();
    const older = entry("a");
    const newer = { ...older, id: "env:a:5", settledAtMs: 5 };
    const store = createLocalStorageSettlementStore(() => storage, events);
    await store.saveInbox(inbox([older]));
    await store.saveInbox(inbox([older, newer], [newer.id]));
    // A tab that has not seen the newer notice saves the older one again.
    await createLocalStorageSettlementStore(() => storage, events).saveInbox(inbox([older]));
    const reopened = createSettlementNotificationController({
      store: createLocalStorageSettlementStore(() => storage, events),
    });
    await reopened.hydrate();
    expect(reopened.getSnapshot().visible).toEqual([]);
  });

  it("parses baseline JSON once on steady-state advances while guarding against cross-tab sequence regressions", async () => {
    const storage = new MemoryStorage();
    const store = createLocalStorageSettlementStore(() => storage, events);
    const otherTab = createLocalStorageSettlementStore(() => storage, events);
    const envId = EnvironmentId.make("env");
    const makeBaseline = (snapshotSequence: number, confirmedAtMs = 1_000) =>
      JSON.stringify({ version: 1, snapshotSequence, confirmedAtMs, threads: {} });

    const parseSpy = vi.spyOn(JSON, "parse");
    try {
      await store.saveBaseline(envId, makeBaseline(1));
      // First save against empty storage needs zero JSON.parse calls.
      expect(parseSpy).not.toHaveBeenCalled();

      // Identical payload short-circuits without parsing.
      await store.saveBaseline(envId, makeBaseline(1));
      expect(parseSpy).not.toHaveBeenCalled();

      // Second save warms the cache; subsequent steady-state advances parse only `next` (once).
      await store.saveBaseline(envId, makeBaseline(2));
      parseSpy.mockClear();
      await store.saveBaseline(envId, makeBaseline(3));
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse((await store.loadBaseline(envId))!).snapshotSequence).toBe(3);

      // Another tab advances storage; a stale write from `store` must still be rejected.
      await otherTab.saveBaseline(envId, makeBaseline(5, 2_000));
      await store.saveBaseline(envId, makeBaseline(4, 2_500));
      expect(JSON.parse((await store.loadBaseline(envId))!).snapshotSequence).toBe(5);
    } finally {
      parseSpy.mockRestore();
    }
  });
});
