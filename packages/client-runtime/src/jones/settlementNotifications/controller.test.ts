import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as DateTime from "effect/DateTime";

import { replaceShellArrayAt } from "../../state/shellReducer.ts";
import {
  createSettlementNotificationController,
  type SettlementNotificationStore,
} from "./controller.ts";
import {
  decodeSettlementBaseline,
  decodeSettlementInbox,
  emptyInbox,
  encodeSettlementBaseline,
  encodeSettlementInbox,
  type SettlementOrigin,
  type SettlementOriginResolver,
} from "./model.ts";
import { baseline, entry, env, otherEnv, shell, thread } from "./testFixtures.ts";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function harness() {
  const data = {
    inbox: null as string | null,
    baselines: new Map<EnvironmentId, string>([[env, encodeSettlementBaseline(baseline())]]),
    writes: [] as Array<{ kind: "inbox" | "baseline"; json: string }>,
    failInbox: false,
    failBaseline: false,
  };
  let listener: ((json: string | null) => void) | undefined;
  const store = {
    loadInbox: vi.fn((): Promise<string | null> | string | null => data.inbox),
    saveInbox: vi.fn((json: string): Promise<void> | void => {
      if (data.failInbox) throw new Error("synthetic quota failure");
      data.writes.push({ kind: "inbox", json });
      data.inbox = json;
    }),
    loadBaseline: vi.fn(
      (id: EnvironmentId): Promise<string | null> | string | null => data.baselines.get(id) ?? null,
    ),
    saveBaseline: vi.fn((id: EnvironmentId, json: string): Promise<void> | void => {
      if (data.failBaseline) throw new Error("synthetic baseline failure");
      data.writes.push({ kind: "baseline", json });
      data.baselines.set(id, json);
    }),
    removeBaseline: vi.fn((id: EnvironmentId) => {
      data.baselines.delete(id);
    }),
    listBaselineEnvironmentIds: vi.fn(() => [...data.baselines.keys()]),
    subscribeExternalInbox: vi.fn((callback: (json: string | null) => void) => {
      listener = callback;
      return () => {
        listener = undefined;
      };
    }),
  } satisfies SettlementNotificationStore;
  return { data, store, external: (json: string | null) => listener?.(json) };
}

describe("settlement notification controller", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("keeps omitted older threads available and marks gone only from current family evidence", async () => {
    const h = harness();
    h.data.inbox = encodeSettlementInbox({ ...emptyInbox(), entries: [entry()] });
    const controller = createSettlementNotificationController({ store: h.store });
    await controller.hydrate();
    controller.observe(env, shell(2, []));
    expect(controller.getSnapshot().visible[0]?.threadGone).toBe(false);
    controller.observe(env, shell(3, []), {
      families: [
        { threadId: entry().threadId, generation: 0, family: { snapshotSequence: 2, threads: [] } },
      ],
    });
    expect(controller.getSnapshot().visible[0]?.threadGone).toBe(false);
    controller.observe(env, shell(4, []), {
      families: [
        { threadId: entry().threadId, generation: 1, family: { snapshotSequence: 4, threads: [] } },
      ],
    });
    expect(controller.getSnapshot().visible[0]?.threadGone).toBe(true);
    controller.observe(env, shell(5, [thread("thread-a", 200)]));
    expect(controller.getSnapshot().visible[0]?.threadGone).toBe(false);
    await controller.flush();
  });

  it.each(["cached", "synchronizing"] as const)(
    "hides saved local and remote children in every publication with %s metadata before hydration",
    async (status) => {
      const h = harness();
      const local = entry("local-child");
      const remote = entry("remote-child");
      const parent = entry("parent");
      const unobserved = entry("remote-child", 200, otherEnv);
      h.data.inbox = encodeSettlementInbox({
        ...emptyInbox(),
        entries: [local, remote, parent, unobserved],
      });
      const rows = [
        thread("local-child", 200, {
          lineage: {
            rootThreadId: thread("parent").id,
            parentThreadId: thread("parent").id,
            relationshipToParent: "subagent",
          },
        }),
        thread("parent", 200),
      ];
      const archived = [
        thread("remote-child", 200, {
          delegatedFrom: {
            environmentId: otherEnv,
            threadId: thread("parent").id,
            title: "Remote parent",
          },
          archivedAt: DateTime.makeUnsafe(300),
        }),
      ];
      const controller = createSettlementNotificationController({ store: h.store });
      const publications: string[][] = [];
      const unsubscribe = controller.subscribe(() => {
        publications.push(controller.getSnapshot().visible.map((value) => value.id));
      });
      try {
        controller.observe(env, shell(2, rows, archived, status));
        await controller.hydrate();
        await controller.flush();
        expect(publications.length).toBeGreaterThan(0);
        for (const visible of publications) {
          expect(visible).not.toContain(local.id);
          expect(visible).not.toContain(remote.id);
          expect(visible).toContain(parent.id);
          expect(visible).toContain(unobserved.id);
        }
        expect(
          controller
            .getSnapshot()
            .visible.map((value) => value.id)
            .sort(),
        ).toEqual([parent.id, unobserved.id].sort());
        expect(decodeSettlementInbox(h.data.inbox!).acknowledged).toEqual([]);
        expect(decodeSettlementInbox(h.data.inbox!).entries).toHaveLength(4);

        controller.observe(env, shell(2, rows, archived));
        await controller.flush();
        expect(decodeSettlementInbox(h.data.inbox!).acknowledged).toEqual([local.id, remote.id]);
        const reloaded = createSettlementNotificationController({ store: h.store });
        await reloaded.hydrate();
        expect(
          reloaded
            .getSnapshot()
            .visible.map((value) => value.id)
            .sort(),
        ).toEqual([parent.id, unobserved.id].sort());
      } finally {
        unsubscribe();
      }
    },
  );

  it("hides children when cached metadata arrives after hydration and acknowledges only live rows", async () => {
    const h = harness();
    const entries = [
      entry("child"),
      entry("deleted-child"),
      entry("remote-child"),
      entry("linked-remote-child"),
      entry("missing"),
      entry("deleted-top"),
      entry("child", 200, otherEnv),
    ];
    h.data.inbox = encodeSettlementInbox({ ...emptyInbox(), entries });
    const controller = createSettlementNotificationController({ store: h.store });
    await controller.hydrate();
    const lineage = {
      rootThreadId: thread().id,
      parentThreadId: thread().id,
      relationshipToParent: "subagent" as const,
    };
    const rows = [
      thread("child", 200, { lineage }),
      thread("remote-child", 200, {
        delegatedFrom: { environmentId: otherEnv, threadId: thread().id, title: "Remote parent" },
      }),
      thread("linked-remote-child", 200, {
        delegatedFrom: { environmentId: otherEnv, threadId: thread().id, title: "Remote parent" },
        linkOrigin: { sessionId: "linked-session", label: "Linked machine" },
      }),
      thread("deleted-top", 200, { deletedAt: DateTime.makeUnsafe(300) }),
    ];
    const archived = [
      thread("deleted-child", 200, {
        lineage,
        archivedAt: DateTime.makeUnsafe(300),
        deletedAt: DateTime.makeUnsafe(300),
      }),
    ];
    expect(controller.getSnapshot().visible).toHaveLength(7);
    controller.observe(env, shell(2, rows, archived, "cached"));
    await controller.flush();
    expect(
      controller
        .getSnapshot()
        .visible.map((value) => value.id)
        .sort(),
    ).toEqual(
      entries
        .slice(4)
        .map((value) => value.id)
        .sort(),
    );
    expect(decodeSettlementInbox(h.data.inbox!).acknowledged).toEqual([]);
    controller.observe(env, {
      ...shell(2, rows, archived),
      removedAt: new Map([[entry("missing").threadId, 2]]),
    });
    await controller.flush();
    const persisted = decodeSettlementInbox(h.data.inbox!);
    expect(persisted.acknowledged).toEqual(
      entries
        .slice(0, 4)
        .map((value) => value.id)
        .sort(),
    );
    const retained = persisted.entries;
    expect(retained.map((value) => value.id).sort()).toEqual(
      entries
        .slice(4)
        .map((value) => value.id)
        .sort(),
    );
    expect(
      retained.filter((value) => value.environmentId === env).every((value) => value.threadGone),
    ).toBe(true);
  });

  it("repairs missing child acknowledgements once and does not echo acknowledged external updates", async () => {
    const h = harness();
    const controller = createSettlementNotificationController({ store: h.store });
    await controller.hydrate();
    controller.observe(
      env,
      shell(2, [
        thread("child", 200, {
          lineage: {
            rootThreadId: thread().id,
            parentThreadId: thread().id,
            relationshipToParent: "subagent",
          },
        }),
      ]),
    );
    await controller.flush();
    const saves = h.store.saveInbox.mock.calls.length;
    h.external(encodeSettlementInbox({ ...emptyInbox(), entries: [entry("child")] }));
    await controller.flush();
    expect(controller.getSnapshot().visible).toEqual([]);
    expect(h.store.saveInbox).toHaveBeenCalledTimes(saves + 1);
    const acknowledged = decodeSettlementInbox(h.data.inbox!).acknowledged;
    expect(acknowledged).toEqual([entry("child").id]);
    h.external(encodeSettlementInbox({ ...emptyInbox(), entries: [entry("child")], acknowledged }));
    await controller.flush();
    expect(controller.getSnapshot().visible).toEqual([]);
    expect(h.store.saveInbox).toHaveBeenCalledTimes(saves + 1);
  });

  it("cannot restore a subagent when origin classification finishes after lineage correction", async () => {
    const h = harness();
    const held = deferred<readonly SettlementOrigin[]>();
    const saved = deferred<void>();
    const saveBaseline = h.store.saveBaseline.getMockImplementation()!;
    h.store.saveBaseline.mockImplementation(async (id, json) => {
      await saveBaseline(id, json);
      if (decodeSettlementBaseline(json).snapshotSequence === 3) saved.resolve();
    });
    const controller = createSettlementNotificationController({ store: h.store });
    await controller.hydrate();
    controller.observe(env, shell(2, [thread("child", 200)]), {
      resolveOrigins: () => held.promise,
    });
    await controller.flush();
    controller.observe(
      env,
      shell(3, [
        thread("child", 200, {
          lineage: {
            rootThreadId: thread().id,
            parentThreadId: thread().id,
            relationshipToParent: "subagent",
          },
        }),
      ]),
    );
    held.resolve(["other"]);
    await saved.promise;
    await controller.flush();
    expect(controller.getSnapshot().visible).toEqual([]);
    expect(decodeSettlementInbox(h.data.inbox!).entries).toEqual([]);
    expect(decodeSettlementInbox(h.data.inbox!).acknowledged).toEqual([entry("child").id]);
  });

  it("keeps additive-storage child records hidden on hydration before any shell is available", async () => {
    const h = harness();
    const child = entry("child");
    const top = entry("top");
    h.data.inbox = encodeSettlementInbox({
      ...emptyInbox(),
      entries: [child, top],
      acknowledged: [child.id],
    });
    const controller = createSettlementNotificationController({ store: h.store });
    await controller.hydrate();
    expect(controller.getSnapshot().visible.map((value) => value.id)).toEqual([top.id]);
    await controller.flush();
  });

  it("hydrates once, queues only the latest observation and retains pending/acks received before loading", async () => {
    const h = harness();
    const held = deferred<string | null>();
    const loading = deferred<void>();
    h.store.loadInbox.mockImplementation(() => {
      loading.resolve();
      return held.promise;
    });
    const old = entry("old", 50);
    const dismissed = entry("dismissed", 60);
    const incoming = entry("external", 70, otherEnv);
    const controller = createSettlementNotificationController({ store: h.store, now: () => 1_000 });
    const hydration = controller.hydrate();
    expect(controller.hydrate()).toBe(hydration);
    await loading.promise;
    controller.observe(
      env,
      shell(2, [thread("thread-a", 200), thread("old"), thread("dismissed")]),
    );
    controller.observe(
      env,
      shell(3, [thread("thread-a", 300), thread("old"), thread("dismissed")]),
    );
    controller.dismiss([dismissed.id]);
    h.external(encodeSettlementInbox({ ...emptyInbox(), entries: [incoming] }));
    expect(controller.getSnapshot().persistence).toBe("loading");
    expect(h.store.saveBaseline).not.toHaveBeenCalled();
    held.resolve(encodeSettlementInbox({ ...emptyInbox(), entries: [old, dismissed] }));
    await hydration;
    await controller.flush();
    expect(controller.getSnapshot().visible.map((value) => value.id)).toEqual([
      entry("thread-a", 300).id,
      incoming.id,
      old.id,
    ]);
    expect(decodeSettlementInbox(h.data.inbox!).acknowledged).toContain(dismissed.id);
    expect(h.store.loadInbox).toHaveBeenCalledTimes(1);
    expect(h.store.subscribeExternalInbox).toHaveBeenCalledTimes(1);
  });

  it("gates new-environment comparisons on its async baseline load", async () => {
    const h = harness();
    h.data.baselines.clear();
    const controller = createSettlementNotificationController({ store: h.store });
    await controller.hydrate();
    const held = deferred<string | null>();
    h.store.loadBaseline.mockImplementation(() => held.promise);
    controller.observe(env, shell(2, [thread("thread-a", 200)]));
    expect(controller.getSnapshot().visible).toEqual([]);
    held.resolve(encodeSettlementBaseline(baseline()));
    await controller.flush();
    expect(controller.getSnapshot().visible.map((value) => value.id)).toEqual([entry().id]);
  });

  it("serializes coherent inbox-before-baseline writes while observations and dismissal race an async save", async () => {
    const h = harness();
    const controller = createSettlementNotificationController({ store: h.store, now: () => 1_000 });
    await controller.hydrate();
    const entered = deferred<void>();
    const release = deferred<void>();
    const saveInbox = h.store.saveInbox.getMockImplementation()!;
    h.store.saveInbox.mockImplementationOnce(async (json) => {
      entered.resolve();
      await release.promise;
      await saveInbox(json);
    });
    controller.observe(env, shell(2, [thread("thread-a", 200)]));
    await entered.promise;
    controller.observe(env, shell(3, [thread("thread-a", 300)]));
    controller.dismiss([entry().id]);
    expect(h.store.saveBaseline).not.toHaveBeenCalled();
    release.resolve();
    await controller.flush();
    expect(h.data.writes.map((write) => write.kind)).toEqual([
      "inbox",
      "baseline",
      "inbox",
      "baseline",
    ]);
    expect(decodeSettlementBaseline(h.data.writes[1]!.json).snapshotSequence).toBe(2);
    expect(decodeSettlementBaseline(h.data.writes[3]!.json).snapshotSequence).toBe(3);
    const firstInbox = decodeSettlementInbox(h.data.writes[0]!.json);
    expect(firstInbox.entries.map((value) => value.id)).toEqual([entry().id]);
    expect(controller.getSnapshot().visible.map((value) => value.id)).toEqual([
      entry("thread-a", 300).id,
    ]);
    expect(decodeSettlementInbox(h.data.inbox!).acknowledged).toContain(entry().id);
  });

  it("flush includes a baseline-only observation arriving during an async save", async () => {
    const h = harness();
    const controller = createSettlementNotificationController({ store: h.store });
    await controller.hydrate();
    const entered = deferred<void>();
    const release = deferred<void>();
    const saveBaseline = h.store.saveBaseline.getMockImplementation()!;
    h.store.saveBaseline.mockImplementationOnce(async (id, json) => {
      entered.resolve();
      await release.promise;
      await saveBaseline(id, json);
    });
    controller.observe(env, shell(2, [thread()]));
    const flushed = controller.flush();
    await entered.promise;
    controller.observe(env, shell(3, [thread()]));
    release.resolve();
    await flushed;
    expect(decodeSettlementBaseline(h.data.baselines.get(env)!).snapshotSequence).toBe(3);
    expect(h.store.saveBaseline).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.store.saveBaseline).toHaveBeenCalledTimes(2);
  });

  it("replays safely after a crash between the inbox and baseline saves, including dismissed events", async () => {
    const h = harness();
    h.data.failBaseline = true;
    const first = createSettlementNotificationController({ store: h.store, now: () => 1_000 });
    await first.hydrate();
    first.observe(env, shell(2, [thread("thread-a", 200)]));
    await first.flush();
    expect(decodeSettlementBaseline(h.data.baselines.get(env)!).snapshotSequence).toBe(1);
    expect(decodeSettlementInbox(h.data.inbox!).entries).toHaveLength(1);
    first.dismiss([entry().id]);
    await first.flush();
    h.data.failBaseline = false;
    const restarted = createSettlementNotificationController({ store: h.store, now: () => 2_000 });
    restarted.observe(env, shell(2, [thread("thread-a", 200)]));
    await restarted.flush();
    expect(restarted.getSnapshot().visible).toEqual([]);
    expect(decodeSettlementInbox(h.data.inbox!).entries).toHaveLength(1);
    expect(decodeSettlementInbox(h.data.inbox!).acknowledged).toEqual([entry().id]);
  });

  it("does not advance any baseline after a failed inbox save, and retries from memory", async () => {
    const h = harness();
    h.data.failInbox = true;
    const saveInbox = h.store.saveInbox.getMockImplementation()!;
    h.store.saveInbox.mockImplementation(async (json) => {
      await saveInbox(json);
    });
    const log = vi.fn();
    const controller = createSettlementNotificationController({ store: h.store, log });
    await controller.hydrate();
    controller.observe(env, shell(2, [thread("thread-a", 200)]));
    await expect(controller.flush()).resolves.toBeUndefined();
    expect(controller.getSnapshot().persistence).toBe("degraded");
    expect(controller.getSnapshot().visible).toHaveLength(1);
    expect(h.store.saveBaseline).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("settlement-notifications.inbox-save-failed", undefined);
    h.data.failInbox = false;
    controller.observe(env, shell(3, [thread("thread-a", 200)]));
    await controller.flush();
    expect(controller.getSnapshot().persistence).toBe("ok");
    expect(decodeSettlementBaseline(h.data.baselines.get(env)!).snapshotSequence).toBe(3);
  });

  it("recovers a transient inbox read failure before replacing durable pending notices or acknowledgements", async () => {
    const h = harness();
    const pending = entry();
    const acknowledged = entry("acknowledged", 150);
    h.data.inbox = encodeSettlementInbox({
      ...emptyInbox(),
      entries: [pending, acknowledged],
      acknowledged: [acknowledged.id],
    });
    h.data.baselines.set(
      env,
      encodeSettlementBaseline(
        baseline({
          threads: { "thread-a": 200, acknowledged: 150 },
          watermarkMs: 200,
        }),
      ),
    );
    h.store.loadInbox.mockImplementationOnce(() => {
      throw new Error("temporary SQLite read failure");
    });
    const controller = createSettlementNotificationController({ store: h.store });
    controller.observe(env, shell(2, [thread("thread-a", 200), thread("acknowledged", 150)]));
    await controller.hydrate();
    await controller.flush();
    expect(controller.getSnapshot().visible.map((value) => value.id)).toEqual([pending.id]);
    expect(decodeSettlementInbox(h.data.inbox!).acknowledged).toContain(acknowledged.id);
    const restarted = createSettlementNotificationController({ store: h.store });
    await restarted.hydrate();
    expect(restarted.getSnapshot().visible.map((value) => value.id)).toEqual([pending.id]);
  });

  it("preserves unread durable state and baselines until a failed inbox read can be retried", async () => {
    const h = harness();
    const pending = entry();
    const acknowledged = entry("acknowledged", 150);
    const original = encodeSettlementInbox({
      ...emptyInbox(),
      entries: [pending, acknowledged],
      acknowledged: [acknowledged.id],
    });
    h.data.inbox = original;
    h.store.loadInbox.mockImplementation(() => {
      throw new Error("SQLite temporarily unreadable");
    });
    const controller = createSettlementNotificationController({ store: h.store });
    controller.observe(
      env,
      shell(2, [thread("thread-a", 200), thread("new", 300), thread("acknowledged", 150)]),
    );
    await controller.flush();
    expect(h.data.inbox).toBe(original);
    expect(h.store.saveInbox).not.toHaveBeenCalled();
    expect(h.store.saveBaseline).not.toHaveBeenCalled();
    expect(controller.getSnapshot().persistence).toBe("degraded");
    h.store.loadInbox.mockImplementation(() => h.data.inbox);
    await controller.flush();
    expect(controller.getSnapshot().visible.map((value) => value.id)).toEqual([
      entry("new", 300).id,
      pending.id,
    ]);
    expect(decodeSettlementInbox(h.data.inbox!).acknowledged).toContain(acknowledged.id);
    expect(decodeSettlementBaseline(h.data.baselines.get(env)!).snapshotSequence).toBe(2);
    expect(controller.getSnapshot().persistence).toBe("ok");
  });

  it.each([
    "not json",
    '{"version":2}',
    encodeSettlementBaseline(baseline({ environmentId: otherEnv })),
  ])("silently rebaselines corrupt or foreign baseline data: %s", async (bad) => {
    const h = harness();
    h.data.inbox = "broken inbox";
    h.data.baselines.set(env, bad);
    const controller = createSettlementNotificationController({ store: h.store });
    controller.observe(env, shell(2, [thread("thread-a", 200)]));
    await controller.flush();
    expect(controller.getSnapshot().visible).toEqual([]);
    expect(controller.getSnapshot().persistence).toBe("ok");
    expect(decodeSettlementBaseline(h.data.baselines.get(env)!).snapshotSequence).toBe(2);
    expect(decodeSettlementInbox(h.data.inbox!).entries).toEqual([]);
  });

  it("merges external tombstones monotonically and preserves unseen arrivals racing a click", async () => {
    const h = harness();
    const controller = createSettlementNotificationController({ store: h.store });
    await controller.hydrate();
    controller.observe(env, shell(2, [thread("thread-a", 200)]));
    const shown = controller.getSnapshot().visible.map((value) => value.id);
    h.external(encodeSettlementInbox({ ...emptyInbox(), entries: [entry("b", 300, otherEnv)] }));
    controller.dismiss(shown);
    h.external(encodeSettlementInbox({ ...emptyInbox(), entries: [entry()] }));
    await controller.flush();
    expect(controller.getSnapshot().visible.map((value) => value.threadId)).toEqual(["b"]);
    h.external(
      encodeSettlementInbox({ ...emptyInbox(), acknowledged: [entry("b", 300, otherEnv).id] }),
    );
    await controller.flush();
    expect(controller.getSnapshot().visible).toEqual([]);
    const restarted = createSettlementNotificationController({ store: h.store });
    await restarted.hydrate();
    expect(restarted.getSnapshot().visible).toEqual([]);
  });

  it("does not echo metadata-only storage changes between tabs with different shell views", async () => {
    const h = harness();
    const controller = createSettlementNotificationController({ store: h.store });
    await controller.hydrate();
    controller.observe(env, shell(2, [thread("thread-a", 200, { title: "Current title" })]));
    await controller.flush();
    const saves = h.store.saveInbox.mock.calls.length;
    h.external(
      encodeSettlementInbox({
        ...emptyInbox(),
        entries: [{ ...entry(), title: "Stale other tab" }],
      }),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.store.saveInbox).toHaveBeenCalledTimes(saves);
    expect(controller.getSnapshot().visible[0]?.title).toBe("Current title");
  });

  it("keeps snapshot references stable and subscriptions independent of baseline-only writes", async () => {
    const h = harness();
    const controller = createSettlementNotificationController({ store: h.store });
    await controller.hydrate();
    const listener = vi.fn();
    const unsubscribe = controller.subscribe(listener);
    const initial = controller.getSnapshot();
    controller.observe(env, shell(2, [thread()]));
    await controller.flush();
    expect(controller.getSnapshot()).toBe(initial);
    expect(listener).not.toHaveBeenCalled();
    controller.observe(env, shell(3, [thread("thread-a", 200)]));
    const arrival = controller.getSnapshot();
    controller.observe(env, shell(3, [thread("thread-a", 200)]));
    await controller.flush();
    expect(controller.getSnapshot()).toBe(arrival);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    controller.dismiss([entry().id]);
    await controller.flush();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("refreshes persisted titles and keeps gone entries and removed-environment baselines indefinitely", async () => {
    const h = harness();
    h.data.inbox = encodeSettlementInbox({ ...emptyInbox(), entries: [entry()] });
    const controller = createSettlementNotificationController({
      store: h.store,
      now: () => 100 * 86_400_000,
    });
    await controller.hydrate();
    controller.observe(env, shell(2, [thread("thread-a", 200, { title: "Renamed" })]));
    expect(controller.getSnapshot().visible[0]?.title).toBe("Renamed");
    controller.observe(
      env,
      shell(3, [thread("thread-a", 200, { deletedAt: DateTime.makeUnsafe(300) })]),
    );
    expect(controller.getSnapshot().visible[0]).toMatchObject({
      id: entry().id,
      title: "Renamed",
      threadGone: true,
    });
    controller.observe(env, shell(4, []));
    controller.noteCatalog([]);
    await controller.flush();
    expect(h.store.removeBaseline).not.toHaveBeenCalled();
    expect(h.data.baselines.has(env)).toBe(true);
    expect(controller.getSnapshot().visible).toHaveLength(1);
  });

  it("debounces baseline-only writes and flushes before the timer fires", async () => {
    const h = harness();
    const controller = createSettlementNotificationController({ store: h.store });
    await controller.hydrate();
    controller.observe(env, shell(2, [thread()]));
    await vi.advanceTimersByTimeAsync(999);
    expect(h.store.saveBaseline).not.toHaveBeenCalled();
    controller.observe(env, shell(3, [thread()]));
    await controller.flush();
    expect(h.store.saveBaseline).toHaveBeenCalledTimes(1);
    expect(decodeSettlementBaseline(h.data.baselines.get(env)!).snapshotSequence).toBe(3);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.store.saveBaseline).toHaveBeenCalledTimes(1);
  });

  it("silences positive client evidence while retaining mixed other and unknown arrivals", async () => {
    const h = harness();
    const controller = createSettlementNotificationController({ store: h.store, now: () => 1_000 });
    await controller.hydrate();
    const resolveOrigins = vi.fn<SettlementOriginResolver>(async () => [
      "client",
      "other",
      "unknown",
    ]);
    controller.observe(
      env,
      shell(2, [thread("manual", 200), thread("agent", 300), thread("unknown", 400)]),
      { resolveOrigins },
    );
    await controller.flush();
    expect(controller.getSnapshot().visible.map((value) => value.threadId)).toEqual([
      "unknown",
      "agent",
    ]);
    expect(controller.getSnapshot().visible.every((value) => value.detectedAtMs === 1_000)).toBe(
      true,
    );
    expect(decodeSettlementBaseline(h.data.baselines.get(env)!).snapshotSequence).toBe(2);
    expect(decodeSettlementInbox(h.data.inbox!).acknowledged).toEqual([]);
  });

  it.each([null, [], ["client", "other"], ["unexpected"], ["unknown"]])(
    "notifies conservatively for absent, malformed or unknown origin results: %j",
    async (origins) => {
      const h = harness();
      const controller = createSettlementNotificationController({ store: h.store });
      await controller.hydrate();
      controller.observe(env, shell(2, [thread("thread-a", 200)]), {
        resolveOrigins: async () => origins as readonly SettlementOrigin[] | null,
      });
      await controller.flush();
      expect(controller.getSnapshot().visible.map((value) => value.id)).toEqual([entry().id]);
    },
  );

  it("retries at bounded offsets and preserves detection time before conservative exhaustion", async () => {
    const h = harness();
    let nowMs = 1_000;
    const log = vi.fn();
    const controller = createSettlementNotificationController({
      store: h.store,
      now: () => nowMs,
      log,
    });
    await controller.hydrate();
    const detectedAtMs = nowMs;
    const attempts: number[] = [];
    const resolveOrigins = vi.fn<SettlementOriginResolver>(async () => {
      attempts.push(nowMs - detectedAtMs);
      throw new Error("temporarily unavailable");
    });
    controller.observe(env, shell(2, [thread("thread-a", 200)]), { resolveOrigins });
    await controller.flush();
    expect(h.store.saveBaseline).not.toHaveBeenCalled();
    expect(attempts).toEqual([0]);
    for (const offset of [2_000, 5_000, 15_000]) {
      await vi.advanceTimersByTimeAsync(detectedAtMs + offset - nowMs - 1);
      expect(attempts.at(-1)).toBe(nowMs - detectedAtMs);
      expect(log).not.toHaveBeenCalled();
      nowMs = detectedAtMs + offset;
      await vi.advanceTimersByTimeAsync(1);
    }
    await controller.flush();
    expect(attempts).toEqual([0, 2_000, 5_000, 15_000]);
    expect(controller.getSnapshot().visible[0]?.detectedAtMs).toBe(detectedAtMs);
    expect(decodeSettlementBaseline(h.data.baselines.get(env)!).snapshotSequence).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(resolveOrigins).toHaveBeenCalledTimes(4);
    expect(log.mock.calls).toEqual([["settlement-notifications.origin-unresolved", undefined]]);
  });

  it("uses a recovered retry's positive evidence without generating a notice", async () => {
    const h = harness();
    const log = vi.fn();
    const controller = createSettlementNotificationController({ store: h.store, log });
    await controller.hydrate();
    const resolveOrigins = vi
      .fn<SettlementOriginResolver>()
      .mockRejectedValueOnce(new Error("config not yet ready"))
      .mockResolvedValue(["client"]);
    controller.observe(env, shell(2, [thread("thread-a", 200)]), { resolveOrigins });
    await controller.flush();
    await vi.advanceTimersByTimeAsync(2_000);
    await controller.flush();
    expect(controller.getSnapshot().visible).toEqual([]);
    expect(decodeSettlementBaseline(h.data.baselines.get(env)!).snapshotSequence).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(resolveOrigins).toHaveBeenCalledTimes(2);
    expect(log).not.toHaveBeenCalled();
  });

  it("flushes other environments while a lookup stalls and redetects pending arrivals after restart", async () => {
    const h = harness();
    h.data.baselines.set(otherEnv, encodeSettlementBaseline(baseline({ environmentId: otherEnv })));
    const held = deferred<readonly SettlementOrigin[]>();
    const first = createSettlementNotificationController({ store: h.store });
    await first.hydrate();
    first.observe(env, shell(2, [thread("thread-a", 200)]), { resolveOrigins: () => held.promise });
    first.observe(env, shell(3, [thread("thread-a", 200)]), { resolveOrigins: () => held.promise });
    first.observe(otherEnv, shell(2, [thread("thread-a", 300)]));
    await first.flush();
    expect(decodeSettlementBaseline(h.data.baselines.get(env)!).snapshotSequence).toBe(1);
    expect(decodeSettlementBaseline(h.data.baselines.get(otherEnv)!).snapshotSequence).toBe(2);
    expect(
      decodeSettlementInbox(h.data.inbox!).entries.map((value) => value.environmentId),
    ).toEqual([otherEnv]);
    const restarted = createSettlementNotificationController({ store: h.store });
    const resolveOrigins = vi.fn<SettlementOriginResolver>(async () => ["other"]);
    restarted.observe(env, shell(3, [thread("thread-a", 200)]), { resolveOrigins });
    await restarted.flush();
    expect(resolveOrigins).toHaveBeenCalledTimes(1);
    expect(restarted.getSnapshot().visible.map((value) => value.id)).toContain(entry().id);
    held.resolve(["other"]);
    await first.flush();
  });

  it("bounds stalled attempts and ignores late client evidence after fallback", async () => {
    const h = harness();
    const log = vi.fn();
    const controller = createSettlementNotificationController({ store: h.store, log });
    await controller.hydrate();
    const held = deferred<readonly SettlementOrigin[]>();
    const resolveOrigins = vi.fn<SettlementOriginResolver>(() => held.promise);
    controller.observe(env, shell(2, [thread("thread-a", 200)]), { resolveOrigins });
    await controller.flush();
    expect(h.store.saveBaseline).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(24_999);
    expect(controller.getSnapshot().visible).toEqual([]);
    expect(log).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await controller.flush();
    expect(resolveOrigins).toHaveBeenCalledTimes(4);
    expect(controller.getSnapshot().visible.map((value) => value.id)).toEqual([entry().id]);
    held.resolve(["client"]);
    await controller.flush();
    expect(controller.getSnapshot().visible.map((value) => value.id)).toEqual([entry().id]);
    expect(log.mock.calls).toEqual([["settlement-notifications.origin-unresolved", undefined]]);
  });

  it("merges out-of-order classifications with current observations, titles and dismissals", async () => {
    const h = harness();
    const controller = createSettlementNotificationController({ store: h.store, now: () => 1_000 });
    await controller.hydrate();
    const old = deferred<readonly SettlementOrigin[]>();
    const recent = deferred<readonly SettlementOrigin[]>();
    const recentPublished = deferred<void>();
    const unsubscribe = controller.subscribe(() => {
      if (controller.getSnapshot().visible.some((value) => value.id === entry("another", 400).id))
        recentPublished.resolve();
    });
    const baselineSaved = deferred<void>();
    const saveBaseline = h.store.saveBaseline.getMockImplementation()!;
    h.store.saveBaseline.mockImplementation(async (id, json) => {
      await saveBaseline(id, json);
      if (id === env && decodeSettlementBaseline(json).snapshotSequence === 4)
        baselineSaved.resolve();
    });
    controller.observe(env, shell(2, [thread("thread-a", 200), thread("another")]), {
      resolveOrigins: () => old.promise,
    });
    controller.observe(env, shell(3, [thread("thread-a", 300), thread("another", 400)]), {
      resolveOrigins: () => recent.promise,
    });
    await controller.flush();
    expect(controller.getSnapshot().visible).toEqual([]);
    expect(h.store.saveBaseline).not.toHaveBeenCalled();
    recent.resolve(["other", "other"]);
    await recentPublished.promise;
    unsubscribe();
    await controller.flush();
    expect(controller.getSnapshot().visible.map((value) => value.id)).toEqual([
      entry("another", 400).id,
      entry("thread-a", 300).id,
    ]);
    expect(h.store.saveBaseline).not.toHaveBeenCalled();
    controller.dismiss([entry("thread-a", 300).id]);
    controller.observe(
      env,
      shell(4, [thread("thread-a", 300), thread("another", 400, { title: "Renamed" })]),
    );
    old.resolve(["other"]);
    await baselineSaved.promise;
    await controller.flush();
    expect(controller.getSnapshot().visible.map((value) => value.title)).toEqual(["Renamed"]);
    expect(decodeSettlementInbox(h.data.inbox!).acknowledged).toEqual([entry("thread-a", 300).id]);
    expect(decodeSettlementBaseline(h.data.baselines.get(env)!).snapshotSequence).toBe(4);
  });

  it("retains the unread-inbox recovery gate for a classified silent arrival", async () => {
    const h = harness();
    const original = encodeSettlementInbox({ ...emptyInbox(), entries: [entry("old", 150)] });
    h.data.inbox = original;
    h.store.loadInbox.mockImplementation(() => {
      throw new Error("read unavailable");
    });
    const controller = createSettlementNotificationController({ store: h.store });
    controller.observe(env, shell(2, [thread("thread-a", 200), thread("old")]), {
      resolveOrigins: async () => ["client"],
    });
    await controller.flush();
    expect(h.data.inbox).toBe(original);
    expect(h.store.saveBaseline).not.toHaveBeenCalled();
    h.store.loadInbox.mockImplementation(() => h.data.inbox);
    await controller.flush();
    expect(controller.getSnapshot().visible.map((value) => value.id)).toEqual([
      entry("old", 150).id,
    ]);
    expect(decodeSettlementBaseline(h.data.baselines.get(env)!).snapshotSequence).toBe(2);
  });

  it("does not let a silent manual transition suppress a later actual agent settlement", async () => {
    const h = harness();
    const controller = createSettlementNotificationController({ store: h.store });
    await controller.hydrate();
    const resolveOrigins = vi.fn<SettlementOriginResolver>(async (arrivals) =>
      arrivals.map((arrival) => (arrival.settledAtMs === 200 ? "client" : "other")),
    );
    controller.observe(env, shell(2, [thread("thread-a", 200)]), { resolveOrigins });
    await controller.flush();
    expect(controller.getSnapshot().visible).toEqual([]);
    // Re-observing a no-op creates neither a classification nor future suppression.
    controller.observe(env, shell(3, [thread("thread-a", 200)]), { resolveOrigins });
    controller.observe(env, shell(4, [thread("thread-a")]), { resolveOrigins });
    controller.observe(env, shell(5, [thread("thread-a", 300)]), { resolveOrigins });
    await controller.flush();
    expect(resolveOrigins).toHaveBeenCalledTimes(2);
    expect(controller.getSnapshot().visible.map((value) => value.id)).toEqual([
      entry("thread-a", 300).id,
    ]);
  });

  it("persists a completed classification's inbox before its baseline when completion races a save", async () => {
    const h = harness();
    const controller = createSettlementNotificationController({ store: h.store });
    await controller.hydrate();
    const entered = deferred<void>();
    const release = deferred<void>();
    const held = deferred<readonly SettlementOrigin[]>();
    const saveInbox = h.store.saveInbox.getMockImplementation()!;
    h.store.saveInbox.mockImplementationOnce(async (json) => {
      entered.resolve();
      await release.promise;
      await saveInbox(json);
    });
    controller.observe(env, shell(2, [thread("thread-a", 200)]), {
      resolveOrigins: () => held.promise,
    });
    controller.dismiss([entry("older", 50).id]);
    await entered.promise;
    held.resolve(["other"]);
    controller.observe(env, shell(3, [thread("thread-a", 200)]));
    release.resolve();
    await controller.flush();
    expect(h.data.writes.map((write) => write.kind)).toEqual(["inbox", "inbox", "baseline"]);
    expect(decodeSettlementInbox(h.data.writes[0]!.json).entries).toEqual([]);
    expect(decodeSettlementInbox(h.data.writes[1]!.json).entries.map((value) => value.id)).toEqual([
      entry().id,
    ]);
    expect(decodeSettlementBaseline(h.data.baselines.get(env)!).snapshotSequence).toBe(3);
  });

  it("skips saveInbox on baseline-only flushes and fast-paths streaming-only single-thread updates without missing real transitions", async () => {
    const h = harness();
    const controller = createSettlementNotificationController({ store: h.store });
    await controller.hydrate();
    const baseA = thread("thread-a");
    const baseB = thread("thread-b");
    const initialThreads = [baseA, baseB];
    controller.observe(env, shell(2, initialThreads));
    await controller.flush();
    expect(h.store.saveInbox).not.toHaveBeenCalled();
    expect(h.store.saveBaseline).toHaveBeenCalledTimes(1);

    // Streaming-only updates via replaceShellArrayAt advance baseline without touching inbox.
    const streamed1 = replaceShellArrayAt(initialThreads, 0, {
      ...baseA,
      updatedAt: DateTime.makeUnsafe(250),
      itemCount: 5,
      visibleItemCount: 5,
    });
    const streamed2 = replaceShellArrayAt(streamed1, 0, {
      ...streamed1[0]!,
      updatedAt: DateTime.makeUnsafe(260),
      itemCount: 6,
      visibleItemCount: 6,
    });
    controller.observe(env, shell(3, streamed1));
    controller.observe(env, shell(4, streamed2));
    await controller.flush();
    expect(h.store.saveInbox).not.toHaveBeenCalled();
    expect(h.store.saveBaseline).toHaveBeenCalledTimes(2);
    expect(decodeSettlementBaseline(h.data.baselines.get(env)!).snapshotSequence).toBe(4);

    // A real settlement transition on the same single-thread replacement path must still notify
    // and write inbox before baseline.
    h.data.writes.length = 0;
    const settled = replaceShellArrayAt(streamed2, 0, {
      ...streamed2[0]!,
      settledOverride: "settled",
      settledAt: DateTime.makeUnsafe(300),
    });
    controller.observe(env, shell(5, settled));
    await controller.flush();
    expect(controller.getSnapshot().visible.map((value) => value.id)).toEqual([
      entry("thread-a", 300).id,
    ]);
    expect(h.data.writes.map((write) => write.kind)).toEqual(["inbox", "baseline"]);

    // Subsequent baseline-only streaming tick does not rewrite inbox again.
    const streamedAfter = replaceShellArrayAt(settled, 1, {
      ...baseB,
      updatedAt: DateTime.makeUnsafe(350),
      itemCount: 9,
    });
    const inboxCallsBefore = h.store.saveInbox.mock.calls.length;
    controller.observe(env, shell(6, streamedAfter));
    await controller.flush();
    expect(h.store.saveInbox).toHaveBeenCalledTimes(inboxCallsBefore);

    // Renaming a notified thread still updates its visible title.
    const renamed = replaceShellArrayAt(streamedAfter, 0, {
      ...settled[0]!,
      title: "Updated title after streaming",
    });
    controller.observe(env, shell(7, renamed));
    await controller.flush();
    expect(controller.getSnapshot().visible[0]?.title).toBe("Updated title after streaming");
  });

  it("bails out of the streaming fast path when removedAt is non-empty so sequence crossings clear threadGone", async () => {
    const h = harness();
    h.data.inbox = encodeSettlementInbox({ ...emptyInbox(), entries: [entry("thread-a", 300)] });
    const controller = createSettlementNotificationController({ store: h.store });
    await controller.hydrate();

    const baseA = thread("thread-a", 300);
    const baseB = thread("thread-b");
    const removedAt = new Map([[baseA.id, 10]]);
    const threadsAt9 = [baseA, baseB];
    controller.observe(env, { ...shell(9, threadsAt9), generation: 1, removedAt });
    await controller.flush();
    expect(controller.getSnapshot().visible[0]?.threadGone).toBe(true);

    // Same removedAt Map reference and single-thread streaming replacement crossing sequence 10
    // must bail out of tryObserveStreamingOnly so threadA clears threadGone.
    const threadsAt10 = replaceShellArrayAt(threadsAt9, 1, {
      ...baseB,
      updatedAt: DateTime.makeUnsafe(400),
      itemCount: 3,
      visibleItemCount: 3,
    });
    controller.observe(env, { ...shell(10, threadsAt10), generation: 1, removedAt });
    await controller.flush();
    expect(controller.getSnapshot().visible[0]?.threadGone).toBe(false);
  });
});
