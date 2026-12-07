import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  closePopoutSlot,
  EMPTY_POPOUT_SLOTS,
  isSameThread,
  openThreadInSlot,
  resolvePopoutSlotPresence,
  sanitizePopoutSlots,
  slotHoldingThread,
  swapPopoutSlots,
  threadSlot,
  type PopoutSlots,
} from "./popoutSlots";

const env = EnvironmentId.make("environment-local");
const a = scopeThreadRef(env, ThreadId.make("thread-a"));
const b = scopeThreadRef(env, ThreadId.make("thread-b"));
const c = scopeThreadRef(env, ThreadId.make("thread-c"));
const otherEnvA = scopeThreadRef(
  EnvironmentId.make("environment-remote"),
  ThreadId.make("thread-a"),
);

describe("tagged slots", () => {
  it("holds a thread under the `thread` kind and copies only its identity", () => {
    const slot = threadSlot({ ...a, extra: "dropped" } as typeof a);
    expect(slot).toEqual({ kind: "thread", ref: { environmentId: env, threadId: "thread-a" } });
  });

  it("tells threads apart by environment as well as id", () => {
    expect(isSameThread(a, scopeThreadRef(env, ThreadId.make("thread-a")))).toBe(true);
    expect(isSameThread(a, otherEnvA)).toBe(false);
    expect(isSameThread(a, null)).toBe(false);
    expect(isSameThread(null, null)).toBe(false);
  });
});

describe("openThreadInSlot", () => {
  it("opens a thread in either slot without touching the other", () => {
    const left = openThreadInSlot(EMPTY_POPOUT_SLOTS, "left", a);
    expect(left).toEqual({ left: threadSlot(a), right: null });
    expect(openThreadInSlot(left, "right", b)).toEqual({
      left: threadSlot(a),
      right: threadSlot(b),
    });
  });

  it("replaces the thread in a slot", () => {
    const slots = openThreadInSlot(openThreadInSlot(EMPTY_POPOUT_SLOTS, "right", a), "right", b);
    expect(slots).toEqual({ left: null, right: threadSlot(b) });
  });

  it("changes nothing when the slot already shows the thread", () => {
    const slots = openThreadInSlot(EMPTY_POPOUT_SLOTS, "left", a);
    expect(openThreadInSlot(slots, "left", a)).toBe(slots);
  });

  it("moves a thread from the other slot into an empty one, so it is never in both", () => {
    const slots = openThreadInSlot(openThreadInSlot(EMPTY_POPOUT_SLOTS, "right", a), "left", a);
    expect(slots).toEqual({ left: threadSlot(a), right: null });
  });

  it("trades places with the thread that holds the slot, so neither is lost", () => {
    const both: PopoutSlots = { left: threadSlot(a), right: threadSlot(b) };
    expect(openThreadInSlot(both, "left", b)).toEqual({
      left: threadSlot(b),
      right: threadSlot(a),
    });
    expect(openThreadInSlot(both, "right", a)).toEqual({
      left: threadSlot(b),
      right: threadSlot(a),
    });
  });

  it("never puts one thread in both slots across any sequence of opens", () => {
    let slots: PopoutSlots = EMPTY_POPOUT_SLOTS;
    for (const [slot, ref] of [
      ["left", a],
      ["right", a],
      ["left", b],
      ["right", b],
      ["left", c],
      ["right", c],
      ["left", a],
    ] as const) {
      slots = openThreadInSlot(slots, slot, ref);
      expect(slots.left !== null && isSameThread(slots.left.ref, slots.right?.ref ?? null)).toBe(
        false,
      );
    }
  });

  it("treats the same id in another environment as another thread", () => {
    const slots = openThreadInSlot(
      openThreadInSlot(EMPTY_POPOUT_SLOTS, "left", a),
      "right",
      otherEnvA,
    );
    expect(slots).toEqual({ left: threadSlot(a), right: threadSlot(otherEnvA) });
  });
});

describe("closePopoutSlot and swapPopoutSlots", () => {
  const both: PopoutSlots = { left: threadSlot(a), right: threadSlot(b) };

  it("clears only the named slot", () => {
    expect(closePopoutSlot(both, "left")).toEqual({ left: null, right: threadSlot(b) });
    expect(closePopoutSlot(both, "right")).toEqual({ left: threadSlot(a), right: null });
  });

  it("changes nothing when the slot is already empty", () => {
    const slots = closePopoutSlot(both, "left");
    expect(closePopoutSlot(slots, "left")).toBe(slots);
  });

  it("swaps the two slots, an empty one included", () => {
    expect(swapPopoutSlots(both)).toEqual({ left: threadSlot(b), right: threadSlot(a) });
    expect(swapPopoutSlots({ left: threadSlot(a), right: null })).toEqual({
      left: null,
      right: threadSlot(a),
    });
    expect(swapPopoutSlots(EMPTY_POPOUT_SLOTS)).toBe(EMPTY_POPOUT_SLOTS);
  });

  it("finds the slot that holds a thread", () => {
    expect(slotHoldingThread(both, a)).toBe("left");
    expect(slotHoldingThread(both, b)).toBe("right");
    expect(slotHoldingThread(both, c)).toBeNull();
  });
});

describe("sanitizePopoutSlots", () => {
  it("reads saved slots back", () => {
    expect(
      sanitizePopoutSlots({ left: { kind: "thread", ref: a }, right: { kind: "thread", ref: b } }),
    ).toEqual({ left: threadSlot(a), right: threadSlot(b) });
  });

  it.each([null, undefined, 3, "left", [], true])("treats %s as empty", (value) => {
    expect(sanitizePopoutSlots(value)).toEqual(EMPTY_POPOUT_SLOTS);
  });

  it("keeps a good slot when its neighbour is corrupt", () => {
    const good = { kind: "thread", ref: a };
    expect(sanitizePopoutSlots({ left: "junk", right: good })).toEqual({
      left: null,
      right: threadSlot(a),
    });
    expect(
      sanitizePopoutSlots({ left: good, right: { kind: "thread", ref: { threadId: 7 } } }),
    ).toEqual({ left: threadSlot(a), right: null });
  });

  it("drops a kind this build does not know instead of guessing", () => {
    expect(
      sanitizePopoutSlots({
        left: { kind: "workstream", workstreamId: "w1" },
        right: { kind: "thread", ref: b },
      }),
    ).toEqual({ left: null, right: threadSlot(b) });
  });

  it("drops a slot with no kind or no ref", () => {
    expect(sanitizePopoutSlots({ left: { ref: a }, right: { kind: "thread" } })).toEqual(
      EMPTY_POPOUT_SLOTS,
    );
  });

  it("keeps a thread saved in both slots in the left one only", () => {
    expect(
      sanitizePopoutSlots({ left: { kind: "thread", ref: a }, right: { kind: "thread", ref: a } }),
    ).toEqual({ left: threadSlot(a), right: null });
  });
});

describe("resolvePopoutSlotPresence", () => {
  it("is empty with no slot", () => {
    expect(resolvePopoutSlotPresence(null, a)).toBe("empty");
  });

  it("is live while the main chat shows another thread or none", () => {
    expect(resolvePopoutSlotPresence(threadSlot(a), b)).toBe("live");
    expect(resolvePopoutSlotPresence(threadSlot(a), null)).toBe("live");
    expect(resolvePopoutSlotPresence(threadSlot(a), otherEnvA)).toBe("live");
  });

  it("is parked, never dropped, while the main chat shows the slot's thread", () => {
    const slot = threadSlot(a);
    expect(resolvePopoutSlotPresence(slot, a)).toBe("parked");
    // The slot is untouched, so the pop-out is live again once the main chat moves on.
    expect(resolvePopoutSlotPresence(slot, b)).toBe("live");
  });
});
