import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { describe, expect, it } from "vite-plus/test";

import {
  EMPTY_POPOUT_SLOTS,
  popoutSlotThreadRef,
  threadSlot,
  workstreamSlot,
  type PopoutSlots,
} from "./popoutSlots";
import { resolveThreadPaneDrop, type ThreadPaneDropTarget } from "./threadPaneDrop";

const env = EnvironmentId.make("environment-local");
const a = scopeThreadRef(env, ThreadId.make("thread-a"));
const b = scopeThreadRef(env, ThreadId.make("thread-b"));
const c = scopeThreadRef(env, ThreadId.make("thread-c"));
const d = scopeThreadRef(env, ThreadId.make("thread-d"));

const drop = (input: {
  readonly slots?: PopoutSlots;
  readonly main?: ScopedThreadRef | null;
  readonly target: ThreadPaneDropTarget;
  readonly dropped: ScopedThreadRef;
}) =>
  resolveThreadPaneDrop({
    slots: input.slots ?? EMPTY_POPOUT_SLOTS,
    mainThreadRef: input.main ?? null,
    target: input.target,
    dropped: input.dropped,
  });
const onLeft = { kind: "slot", slot: "left" } as const;
const onRight = { kind: "slot", slot: "right" } as const;
const onMain = { kind: "main" } as const;
const both: PopoutSlots = { left: threadSlot(a), right: threadSlot(b) };

describe("dropping on an empty gutter", () => {
  it("opens the dropped thread in that gutter and leaves the main chat alone", () => {
    expect(drop({ main: c, target: onLeft, dropped: a })).toEqual({
      slots: { left: threadSlot(a), right: null },
      openInMain: null,
    });
    expect(drop({ main: c, target: onRight, dropped: a })).toEqual({
      slots: { left: null, right: threadSlot(a) },
      openInMain: null,
    });
  });

  it("does nothing for the thread the main chat already shows, so it is never shown twice", () => {
    const slots = { left: null, right: threadSlot(b) };
    const result = drop({ slots, main: c, target: onLeft, dropped: c });
    expect(result.slots).toBe(slots);
    expect(result.openInMain).toBeNull();
  });

  it("moves a thread out of the other gutter instead of repeating it", () => {
    expect(
      drop({ slots: { left: null, right: threadSlot(a) }, main: c, target: onLeft, dropped: a }),
    ).toEqual({
      slots: { left: threadSlot(a), right: null },
      openInMain: null,
    });
  });
});

describe("dropping a thread on a Workstream gutter", () => {
  const workstream = workstreamSlot("ws-1", c);

  it("gives the gutter to the thread, which the Workstream's pick does not hold", () => {
    expect(
      drop({ slots: { left: workstream, right: null }, main: d, target: onLeft, dropped: c }),
    ).toEqual({ slots: { left: threadSlot(c), right: null }, openInMain: null });
  });

  it("does nothing for the main chat's own thread, which a Workstream has no thread to trade for", () => {
    const slots: PopoutSlots = { left: workstream, right: threadSlot(b) };
    const result = drop({ slots, main: a, target: onLeft, dropped: a });
    expect(result.slots).toBe(slots);
    expect(result.openInMain).toBeNull();
  });

  it("moves a thread out of the other gutter into the Workstream's", () => {
    expect(
      drop({
        slots: { left: workstream, right: threadSlot(a) },
        main: d,
        target: onLeft,
        dropped: a,
      }),
    ).toEqual({ slots: { left: threadSlot(a), right: workstream }, openInMain: null });
  });

  it("leaves a Workstream gutter alone when its thread is sent to the main chat", () => {
    const slots: PopoutSlots = { left: workstream, right: null };
    const result = drop({ slots, main: d, target: onMain, dropped: c });
    expect(result.slots).toBe(slots);
    expect(result.openInMain).toEqual(c);
  });
});

describe("dropping on an occupied pop-out", () => {
  it("swaps in the dropped thread, which leaves the displaced one off screen", () => {
    expect(drop({ slots: both, main: c, target: onLeft, dropped: d })).toEqual({
      slots: { left: threadSlot(d), right: threadSlot(b) },
      openInMain: null,
    });
  });

  it("trades places with the other slot when the thread is already there", () => {
    expect(drop({ slots: both, main: c, target: onLeft, dropped: b })).toEqual({
      slots: { left: threadSlot(b), right: threadSlot(a) },
      openInMain: null,
    });
  });

  it("does nothing when the pane already shows the thread", () => {
    const result = drop({ slots: both, main: c, target: onRight, dropped: b });
    expect(result.slots).toBe(both);
    expect(result.openInMain).toBeNull();
  });

  it("exchanges with the main chat when the main chat's thread is dropped on it", () => {
    expect(drop({ slots: both, main: c, target: onLeft, dropped: c })).toEqual({
      // thread-c leaves the main chat for the left pane, and thread-a takes the main chat.
      slots: { left: threadSlot(c), right: threadSlot(b) },
      openInMain: a,
    });
  });

  it("only trades the slots when the main chat's thread is parked in the other one", () => {
    const parked: PopoutSlots = { left: threadSlot(a), right: threadSlot(c) };
    // Main shows thread-c, which the right slot holds parked; no thread may appear twice.
    expect(drop({ slots: parked, main: c, target: onLeft, dropped: c })).toEqual({
      slots: { left: threadSlot(c), right: threadSlot(a) },
      openInMain: null,
    });
  });

  it("replaces a parked pane's thread without moving the main chat", () => {
    const parked: PopoutSlots = { left: threadSlot(c), right: threadSlot(b) };
    expect(drop({ slots: parked, main: c, target: onLeft, dropped: d })).toEqual({
      slots: { left: threadSlot(d), right: threadSlot(b) },
      openInMain: null,
    });
  });
});

describe("dropping on the main chat", () => {
  it("opens the thread in the main chat and leaves the slots alone", () => {
    const result = drop({ slots: both, main: c, target: onMain, dropped: d });
    expect(result.slots).toBe(both);
    expect(result.openInMain).toBe(d);
  });

  it("does nothing for the thread the main chat already shows", () => {
    const result = drop({ slots: both, main: c, target: onMain, dropped: c });
    expect(result.slots).toBe(both);
    expect(result.openInMain).toBeNull();
  });

  it("hands the main chat's thread to the pane the dropped thread came from", () => {
    expect(drop({ slots: both, main: c, target: onMain, dropped: a })).toEqual({
      slots: { left: threadSlot(c), right: threadSlot(b) },
      openInMain: a,
    });
  });

  it("parks the dropped thread when the main chat's own thread already has a pane", () => {
    const parked: PopoutSlots = { left: threadSlot(a), right: threadSlot(c) };
    const result = drop({ slots: parked, main: c, target: onMain, dropped: a });
    expect(result.slots).toBe(parked);
    expect(result.openInMain).toBe(a);
  });

  it("parks the dropped thread when the main chat shows no server thread", () => {
    const result = drop({ slots: both, main: null, target: onMain, dropped: b });
    expect(result.slots).toBe(both);
    expect(result.openInMain).toBe(b);
  });

  it("opens a thread from another environment as a different thread", () => {
    const remote = scopeThreadRef(
      EnvironmentId.make("environment-remote"),
      ThreadId.make("thread-c"),
    );
    expect(drop({ slots: both, main: c, target: onMain, dropped: remote }).openInMain).toBe(remote);
  });
});

describe("invariants", () => {
  it("never puts a thread in both slots, and never asks the main chat for the thread it shows", () => {
    const threads = [a, b, c, d];
    const slotRefs = [null, ...threads];
    const idOf = (ref: ScopedThreadRef | null | undefined) => ref?.threadId ?? null;
    for (const left of slotRefs) {
      for (const right of slotRefs) {
        if (left !== null && idOf(left) === idOf(right)) continue;
        const slots: PopoutSlots = {
          left: left === null ? null : threadSlot(left),
          right: right === null ? null : threadSlot(right),
        };
        for (const main of slotRefs) {
          for (const dropped of threads) {
            for (const target of [onLeft, onRight, onMain]) {
              const result = drop({ slots, main, target, dropped });
              const placed = [
                idOf(popoutSlotThreadRef(result.slots.left)),
                idOf(popoutSlotThreadRef(result.slots.right)),
              ].filter((id) => id !== null);
              expect(new Set(placed).size).toBe(placed.length);
              if (result.openInMain !== null) {
                expect(idOf(result.openInMain)).not.toBe(idOf(main));
              }
            }
          }
        }
      }
    }
  });
});
