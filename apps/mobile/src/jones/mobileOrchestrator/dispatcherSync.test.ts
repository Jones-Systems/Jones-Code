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
  boundDispatcherThreadIdAtom,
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
vi.mock("../../state/session", () => ({ useEnvironmentsWithScope: () => new Set() }));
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
