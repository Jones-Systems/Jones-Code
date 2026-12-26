import { toLiveSubscriptionState } from "@t3tools/client-runtime/jones/live-subscription";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers } from "../../../test/render";
import { recoveringInbox } from "./attentionInbox";

it("marks a stopped attempt as connecting without starting a second retry loop", async () => {
  using _timers = fakeTimers();
  const registry = AtomRegistry.make();
  const raw = Atom.make<AsyncResult.AsyncResult<number | null, string>>(
    AsyncResult.success(1, { waiting: true }),
  );
  const inbox = recoveringInbox(Atom.map(raw, toLiveSubscriptionState<number | null, string>));
  try {
    registry.mount(inbox);
    expect(registry.get(inbox).state).toEqual({ status: "live", value: 1 });
    registry.set(raw, AsyncResult.success(null, { waiting: true }));
    expect(registry.get(inbox)).toEqual({ state: { status: "connecting" }, delay: 0 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(registry.get(inbox).state.status).toBe("connecting");
    registry.set(raw, AsyncResult.success(2, { waiting: true }));
    expect(registry.get(inbox).state).toEqual({ status: "live", value: 2 });
  } finally {
    registry.dispose();
  }
});

it("retries the shared failed stream with backoff, resets on recovery and clears pending retries", async () => {
  using _timers = fakeTimers();
  const registry = AtomRegistry.make();
  let attempts = 0;
  const raw = Atom.make((): AsyncResult.AsyncResult<number, string> => {
    attempts++;
    return attempts === 3
      ? AsyncResult.success(3, { waiting: true })
      : AsyncResult.failure(Cause.fail(`read ${attempts}`));
  });
  const source = Atom.map(raw, toLiveSubscriptionState<number, string>);
  const inbox = recoveringInbox(source);
  const stop = registry.mount(inbox);
  const other = registry.mount(inbox);
  try {
    expect(registry.get(inbox).state.status).toBe("failed");
    await vi.advanceTimersByTimeAsync(999);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(registry.get(inbox).delay).toBe(2000);
    expect(attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(registry.get(inbox).state).toEqual({ status: "live", value: 3 });
    await vi.advanceTimersByTimeAsync(30000);
    expect(attempts).toBe(3);
    registry.refresh(raw);
    expect(registry.get(inbox).delay).toBe(1000);
    for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
      expect(registry.get(inbox).delay).toBe(delay);
      await vi.advanceTimersByTimeAsync(delay);
    }
    expect(attempts).toBe(11);
    stop();
    other();
    await vi.advanceTimersByTimeAsync(30000);
    expect(attempts).toBe(11);
  } finally {
    registry.dispose();
  }
});
