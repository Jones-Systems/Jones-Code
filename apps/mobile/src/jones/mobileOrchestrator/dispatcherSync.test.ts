/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DispatcherFailoverOrder,
  DispatcherSlotState,
} from "@t3tools/contracts/jones/dispatcher";
import {
  mergeDispatcherFailoverOrder,
  startDispatcherFailoverReconciliation,
  syncDispatcherFailoverOrder,
} from "@t3tools/shared/dispatcherFailoverOrder";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { Preferences } from "../../persistence/mobile-preferences";
import { mobilePreferencesAtom } from "../../state/preferences";
import type * as Atom from "effect/reactivity/Atom";
import type { AppStateStatus } from "react-native";
import { describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import {
  collectDispatcherSlotThreadIds,
  dispatcherHistorySessionDateIso,
  formatDispatcherHistoryDate,
  isActiveBoundDispatcherThread,
  resolveDispatcherHistorySessions,
} from "./dispatcherHistory";
import {
  boundDispatcherThreadIdAtom,
  dispatcherHiddenThreadIdsSignatureAtom,
  observedDispatcherSlotAtom,
  readObservedDispatcherSlot,
  retryDispatcherSlot,
  subscribeDispatcherForeground,
} from "./dispatcherSync";

const streams = vi.hoisted(() => ({
  attempts: new Map<string, number>(),
  pushers: new Map<string, (slot: DispatcherSlotState) => void>(),
  slot: {
    slot: "primary" as const,
    revision: 6,
    binding: {
      threadId: "dispatcher" as ThreadId,
      projectId: "project" as ProjectId,
      threadCreatedAt: "2026-12-06T00:00:00Z",
      updatedAt: "2026-12-06T00:00:00Z",
    },
    previousThreadId: null,
    status: "ready" as const,
    modelSummary: null,
  },
}));

// The real subscription emits the current slot and stays open, so every value it delivers
// is a success that is still `waiting`.
vi.mock("@t3tools/client-runtime/state/runtime", async () => {
  const { Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  const Queue = await import("effect/Queue");
  const Stream = await import("effect/Stream");
  const family = Atom.family((environmentId: string) =>
    Atom.make(
      Stream.suspend(() => {
        const attempt = (streams.attempts.get(environmentId) ?? 0) + 1;
        streams.attempts.set(environmentId, attempt);
        if (environmentId === "flaky" && attempt === 1) {
          return Stream.fail(new Error("subscription rejected"));
        }
        return Stream.callback<DispatcherSlotState>((queue) =>
          Effect.sync(() => {
            Queue.offerUnsafe(queue, streams.slot);
            streams.pushers.set(environmentId, (next) => {
              Queue.offerUnsafe(queue, next);
            });
          }),
        );
      }),
    ),
  );
  return {
    createEnvironmentRpcSubscriptionAtomFamily:
      () =>
      ({ environmentId }: { environmentId: string }) =>
        family(environmentId),
    createEnvironmentRpcCommand: (_: unknown, options: { label: string }) => options,
  };
});
vi.mock("react-native", () => ({
  AppState: { addEventListener: () => ({ remove: () => {} }) },
}));
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("../../state/preferences", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    mobilePreferencesAtom: Atom.make(AsyncResult.success({})),
    saveMobilePreferences: {},
  };
});
vi.mock("../../state/server", () => ({ environmentServerConfigsAtom: {} }));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set(),
}));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: { threadShellAtom: () => ({}) },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));

const slot = {
  ...streams.slot,
  binding: {
    ...streams.slot.binding,
    threadId: ThreadId.make("dispatcher"),
    projectId: ProjectId.make("project"),
  },
} satisfies DispatcherSlotState;

describe("observedDispatcherSlotAtom", () => {
  it("does not subscribe or retry during hydration or a manual override, then resumes on clear", async () => {
    const preferences = mobilePreferencesAtom as Atom.Writable<
      AsyncResult.AsyncResult<Preferences>
    >;
    const environmentId = EnvironmentId.make("manual-gate");
    appAtomRegistry.set(preferences, AsyncResult.initial());
    const unmount = appAtomRegistry.mount(observedDispatcherSlotAtom(environmentId));
    expect(readObservedDispatcherSlot(environmentId)).toBeUndefined();
    retryDispatcherSlot(environmentId);
    appAtomRegistry.set(
      preferences,
      AsyncResult.success({
        manualThreadOverride: {
          environmentId,
          threadId: "pinned",
          enabledAt: "2026-12-08T00:00:00Z",
        },
      }),
    );
    expect(readObservedDispatcherSlot(environmentId)).toBeUndefined();
    retryDispatcherSlot(environmentId);
    expect(streams.attempts.has(environmentId)).toBe(false);

    appAtomRegistry.set(preferences, AsyncResult.success({}));
    await expect.poll(() => readObservedDispatcherSlot(environmentId)).toEqual(slot);
    expect(streams.attempts.get(environmentId)).toBe(1);
    unmount();
  });

  it("returns the live slot while the subscription stream remains open", async () => {
    const environmentId = EnvironmentId.make("live");
    const unmount = appAtomRegistry.mount(observedDispatcherSlotAtom(environmentId));
    await expect.poll(() => readObservedDispatcherSlot(environmentId)).toEqual(slot);
    expect(streams.attempts.get(environmentId)).toBe(1);
    // A live subscription is not restarted.
    retryDispatcherSlot(environmentId);
    expect(streams.attempts.get(environmentId)).toBe(1);
    unmount();
  });

  it("retries a failed subscription and then reads its live slot", async () => {
    const environmentId = EnvironmentId.make("flaky");
    const unmount = appAtomRegistry.mount(observedDispatcherSlotAtom(environmentId));
    await expect.poll(() => streams.attempts.get(environmentId)).toBe(1);
    expect(readObservedDispatcherSlot(environmentId)).toBeUndefined();
    retryDispatcherSlot(environmentId);
    await expect.poll(() => readObservedDispatcherSlot(environmentId)).toEqual(slot);
    expect(streams.attempts.get(environmentId)).toBe(2);
    unmount();
  });

  it("keeps boundDispatcherThreadIdAtom quiet across ready <-> routing flips and updates on rotation", async () => {
    const environmentId = EnvironmentId.make("status-flips");
    const atom = boundDispatcherThreadIdAtom(environmentId);
    const notified = vi.fn<(threadId: ThreadId | undefined) => void>();
    const unsubscribe = appAtomRegistry.subscribe(atom, notified);
    const unmountSlot = appAtomRegistry.mount(observedDispatcherSlotAtom(environmentId));
    await expect.poll(() => appAtomRegistry.get(atom)).toBe(slot.binding!.threadId);
    const notificationsAfterBind = notified.mock.calls.length;

    const push = streams.pushers.get(environmentId)!;
    push({ ...slot, revision: 7, status: "routing" });
    await expect.poll(() => readObservedDispatcherSlot(environmentId)?.status).toBe("routing");
    push({ ...slot, revision: 8, status: "ready" });
    await expect.poll(() => readObservedDispatcherSlot(environmentId)?.revision).toBe(8);
    expect(notified).toHaveBeenCalledTimes(notificationsAfterBind);

    const rotatedThreadId = ThreadId.make("dispatcher-rotated");
    push({
      ...slot,
      revision: 9,
      binding: { ...slot.binding!, threadId: rotatedThreadId },
    });
    await expect.poll(() => appAtomRegistry.get(atom)).toBe(rotatedThreadId);
    expect(notified).toHaveBeenLastCalledWith(rotatedThreadId);

    unsubscribe();
    unmountSlot();
  });

  it("collects bound, history, and previousThreadId keys in dispatcherHiddenThreadIdsSignatureAtom while staying quiet on status flips", async () => {
    const environmentId = EnvironmentId.make("history-hiding");
    const atom = dispatcherHiddenThreadIdsSignatureAtom(environmentId);
    const notified = vi.fn<(signature: string) => void>();
    const unsubscribe = appAtomRegistry.subscribe(atom, notified);
    const unmountSlot = appAtomRegistry.mount(observedDispatcherSlotAtom(environmentId));
    await expect
      .poll(() => appAtomRegistry.get(atom))
      .toBe(JSON.stringify([slot.binding!.threadId]));
    const notificationsAfterInitial = notified.mock.calls.length;

    const push = streams.pushers.get(environmentId)!;
    // Status flips keep the exact same signature without notifying subscribers.
    push({ ...slot, revision: 10, status: "routing" });
    await expect.poll(() => readObservedDispatcherSlot(environmentId)?.status).toBe("routing");
    push({ ...slot, revision: 11, status: "ready" });
    await expect.poll(() => readObservedDispatcherSlot(environmentId)?.revision).toBe(11);
    expect(notified).toHaveBeenCalledTimes(notificationsAfterInitial);

    // Rotation on an older server that only sends previousThreadId hides both active and previous.
    const rotated = ThreadId.make("dispatcher-2");
    push({
      ...slot,
      revision: 12,
      binding: { ...slot.binding!, threadId: rotated },
      previousThreadId: slot.binding!.threadId,
    });
    await expect
      .poll(() => JSON.parse(appAtomRegistry.get(atom) || "[]"))
      .toEqual([slot.binding!.threadId, rotated].sort());

    // Newer server sending full history hides active + all history entries + previousThreadId.
    const older = ThreadId.make("dispatcher-0");
    push({
      ...slot,
      revision: 13,
      binding: { ...slot.binding!, threadId: rotated },
      previousThreadId: slot.binding!.threadId,
      history: [
        {
          threadId: slot.binding!.threadId,
          threadCreatedAt: "2026-12-06T00:00:00Z",
          title: "First Dispatcher",
          retiredAt: "2026-12-07T00:00:00Z",
        },
        {
          threadId: older,
          threadCreatedAt: "2026-12-05T00:00:00Z",
          title: "Older Dispatcher",
          retiredAt: "2026-12-06T00:00:00Z",
        },
      ],
    });
    await expect
      .poll(() => JSON.parse(appAtomRegistry.get(atom) || "[]"))
      .toEqual([older, slot.binding!.threadId, rotated].sort());

    unsubscribe();
    unmountSlot();
  });
});

describe("Dispatcher failover-order reconciliation", () => {
  it("retries a transient peer write failure and reconciles again on foreground", async () => {
    const time = "2026-12-08T00:00:00Z";
    const cached = { environmentIds: ["mini", "laptop"], revision: 4, updatedAt: time };
    const stale = { ...cached, environmentIds: ["laptop", "mini"], revision: 3 };
    let stored: DispatcherFailoverOrder = stale;
    let cache: DispatcherFailoverOrder | null = cached;
    const write = vi
      .fn<(order: DispatcherFailoverOrder) => Promise<DispatcherFailoverOrder | undefined>>()
      .mockRejectedValueOnce(new Error("transient"))
      .mockImplementation(
        async (order) => (stored = mergeDispatcherFailoverOrder(stored, [order]) ?? order),
      );
    const listeners = new Set<(state: AppStateStatus) => void>();
    const appState = {
      addEventListener: (_: "change", listener: (state: AppStateStatus) => void) => {
        listeners.add(listener);
        return { remove: () => void listeners.delete(listener) };
      },
    };
    const emit = (state: AppStateStatus) => {
      for (const listener of listeners) listener(state);
    };
    const pass = vi.fn((signal: AbortSignal) =>
      syncDispatcherFailoverOrder(
        [{ read: async () => stored, write }],
        async (update) => (cache = update(cache)),
        signal,
      ),
    );
    const stop = startDispatcherFailoverReconciliation(
      pass,
      (wake) => subscribeDispatcherForeground(wake, appState),
      { retryDelaysMs: [1, 1, 1] },
    );
    // The retry converges without a new connection generation.
    await expect.poll(() => stored).toEqual(cached);
    expect(write).toHaveBeenCalledTimes(2);

    const remote = { ...cached, environmentIds: ["laptop", "mini"], revision: 5 };
    stored = remote;
    const passes = pass.mock.calls.length;
    // A wake starts its pass synchronously, so backgrounding would show up here at once.
    emit("background");
    expect(pass).toHaveBeenCalledTimes(passes);
    emit("active");
    expect(pass).toHaveBeenCalledTimes(passes + 1);
    await expect.poll(() => cache).toEqual(remote);
    stop();
    expect(listeners.size).toBe(0);
  });
});

describe("dispatcherHistory helpers", () => {
  const laptop = EnvironmentId.make("laptop");
  const mini = EnvironmentId.make("mini");

  it("collects bound, history, and previousThreadId keys without duplicates", () => {
    const activeId = ThreadId.make("dispatcher-current");
    const prevId = ThreadId.make("dispatcher-prev");
    const olderId = ThreadId.make("dispatcher-older");
    const legacyPrevId = ThreadId.make("dispatcher-legacy-prev");

    const withHistory: DispatcherSlotState = {
      ...slot,
      binding: { ...slot.binding!, threadId: activeId },
      previousThreadId: prevId,
      history: [
        {
          threadId: prevId,
          threadCreatedAt: "2026-12-24T10:00:00Z",
          title: "Yesterday Dispatcher",
          retiredAt: "2026-12-25T10:00:00Z",
        },
        {
          threadId: olderId,
          threadCreatedAt: "2026-12-23T10:00:00Z",
          title: "Earlier Dispatcher",
        },
      ],
    };
    expect(collectDispatcherSlotThreadIds(withHistory)).toEqual([activeId, prevId, olderId]);

    const legacySlot: DispatcherSlotState = {
      ...slot,
      binding: { ...slot.binding!, threadId: activeId },
      previousThreadId: legacyPrevId,
    };
    expect(collectDispatcherSlotThreadIds(legacySlot)).toEqual([activeId, legacyPrevId]);
    expect(collectDispatcherSlotThreadIds(undefined)).toEqual([]);
  });

  it("resolves retired sessions newest-first, excludes active binding, falls back to previousThreadId, and scopes by host", () => {
    const activeId = slot.binding!.threadId;
    const prevId = ThreadId.make("prev-1");
    const olderId = ThreadId.make("prev-2");

    const sessions = resolveDispatcherHistorySessions(
      laptop,
      {
        ...slot,
        previousThreadId: prevId,
        history: [
          { threadId: activeId, threadCreatedAt: "2026-12-25T10:00:00Z", title: "Active" },
          {
            threadId: prevId,
            threadCreatedAt: "2026-12-24T10:00:00Z",
            title: "  Morning triage  ",
            retiredAt: "2026-12-25T09:00:00Z",
          },
          {
            threadId: olderId,
            threadCreatedAt: "2026-12-23T08:00:00Z",
          },
        ],
      },
      (ref) =>
        ref.environmentId === laptop && ref.threadId === olderId
          ? "Resolved shell title"
          : undefined,
    );

    expect(sessions).toEqual([
      {
        environmentId: laptop,
        threadId: prevId,
        title: "Morning triage",
        threadCreatedAt: "2026-12-24T10:00:00Z",
        retiredAt: "2026-12-25T09:00:00Z",
      },
      {
        environmentId: laptop,
        threadId: olderId,
        title: "Resolved shell title",
        threadCreatedAt: "2026-12-23T08:00:00Z",
        retiredAt: null,
      },
    ]);

    const legacySessions = resolveDispatcherHistorySessions(
      mini,
      { ...slot, previousThreadId: prevId },
      (ref) =>
        ref.environmentId === mini && ref.threadId === prevId ? "Mini previous" : "Wrong host",
    );
    expect(legacySessions).toEqual([
      {
        environmentId: mini,
        threadId: prevId,
        title: "Mini previous",
        threadCreatedAt: null,
        retiredAt: null,
      },
    ]);

    expect(resolveDispatcherHistorySessions(mini, slot)).toEqual([]);
    expect(resolveDispatcherHistorySessions(mini, undefined)).toEqual([]);
    expect(isActiveBoundDispatcherThread(slot, activeId)).toBe(true);
    expect(isActiveBoundDispatcherThread(slot, prevId)).toBe(false);
    expect(
      dispatcherHistorySessionDateIso({
        environmentId: laptop,
        threadId: prevId,
        title: null,
        threadCreatedAt: "2026-12-20T09:00:00Z",
        retiredAt: "2026-12-21T12:00:00Z",
      }),
    ).toBe("2026-12-21T12:00:00Z");
    expect(formatDispatcherHistoryDate("2026-12-21T12:00:00Z", "en-US")).not.toBeNull();
    expect(formatDispatcherHistoryDate("invalid", "en-US")).toBeNull();
    expect(formatDispatcherHistoryDate(null, "en-US")).toBeNull();
  });
});
